import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Harness } from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai/models";
import { defineFactoryDefinitions, type FactoryDefinitions } from "./definitions.ts";

/**
 * Scope resolution and the lazy Harness lifecycle.
 *
 * One SQLite file per factory scope: `<scope>/.pi/factory/durable/factory.sqlite`. The store is
 * opened on the first factory call in that scope, resumed so a crash cut task is counted, and
 * closed on session shutdown. A store that cannot be opened fails closed: every factory tool
 * reports the install line instead of writing a JSON task file.
 *
 * pi-durable is imported dynamically and only here, so the Pi extension still loads in a
 * checkout without the package and the tools can refuse honestly.
 */
export const DURABLE_DIR_REL = path.join(".pi", "factory", "durable");
export const STORE_FILE = "factory.sqlite";

export const INSTALL_LINE =
  "Durable store unavailable: @earendil-works/pi-durable is not installed for this package. " +
  "Install it (npm install @earendil-works/pi-durable@1.6.0) and retry. " +
  "The factory never falls back to JSON task files.";

export class DurableUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DurableUnavailableError";
  }
}

export type DurableRuntime = {
  durable: any;
  sqlite: { openNodeSqliteStorage: (file: string) => Promise<any> };
  models: Models;
  context: any;
  definitions: FactoryDefinitions;
  registry: any;
};

let runtimePromise: Promise<DurableRuntime> | null = null;

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Absolute scope dir: the directory holding .pi/factory.json, whichever form cwd took. */
export function resolveScopeDir(cwd: string): string {
  return path.resolve(cwd);
}

export function storePath(scopeDir: string): string {
  return path.join(resolveScopeDir(scopeDir), DURABLE_DIR_REL, STORE_FILE);
}

async function loadRuntime(): Promise<DurableRuntime> {
  try {
    const [durable, sqlite, ai, chord] = await Promise.all([
      import("@earendil-works/pi-durable"),
      import("@earendil-works/pi-durable/storage/sqlite/node"),
      import("@earendil-works/pi-ai/models"),
      import("@earendil-works/chord/context"),
    ]);
    // Providerless on purpose: the factory stores state, it never generates. A Models instance
    // is required by Harness.open, and an empty catalog answers only if something asks it to run.
    const models = (ai as any).createModels() as Models;
    const durableModule = durable as any;
    const definitions = defineFactoryDefinitions(durableModule);
    const registry = durableModule.createRegistry();
    registry.install({ name: "factory", tasks: [definitions.task] });
    return {
      durable: durableModule,
      sqlite: sqlite as any,
      models,
      context: (chord as any).BACKGROUND_CONTEXT,
      definitions,
      registry,
    } satisfies DurableRuntime;
  } catch (error) {
    throw new DurableUnavailableError(`${INSTALL_LINE} (${errorText(error)})`, { cause: error });
  }
}

export function durableRuntime(): Promise<DurableRuntime> {
  runtimePromise ??= loadRuntime();
  return runtimePromise;
}

export type ScopeStore = {
  scopeDir: string;
  file: string;
  harness: Harness;
  root: any;
  runtime: DurableRuntime;
};

const stores = new Map<string, Promise<ScopeStore>>();
const scopeQueues = new Map<string, Promise<void>>();
const activeScopes = new AsyncLocalStorage<Set<string>>();

/**
 * Serialise operations targeting the same factory scope in arrival order (re-entrant for nested
 * store calls inside an already-queued operation on the same scope).
 *
 * When a model emits dependent factory tool calls in one parallel turn (for example
 * `recordReview` + `canMerge`, or `mergeTask` + `cleanupTask`), every tool executes its
 * read/verify/commit cycle inside one FIFO queue per scope dir. A later read or gate call
 * therefore waits for any earlier in-flight mutation to commit before reading the ledger,
 * eliminating same-turn stale reads without arbitrary sleeps or prompt workarounds.
 */
export function runInScope<T>(scopeDir: string, fn: () => Promise<T>): Promise<T> {
  const key = resolveScopeDir(scopeDir);
  const held = activeScopes.getStore();
  if (held?.has(key)) return fn();
  const prev = scopeQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  scopeQueues.set(key, tail);
  return prev
    .then(() => {
      const nextHeld = new Set(held);
      nextHeld.add(key);
      return activeScopes.run(nextHeld, fn);
    })
    .finally(() => {
      release();
      if (scopeQueues.get(key) === tail) scopeQueues.delete(key);
    });
}

async function openStore(scopeDir: string): Promise<ScopeStore> {
  const runtime = await durableRuntime();
  const file = storePath(scopeDir);
  let storage: any;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    storage = await runtime.sqlite.openNodeSqliteStorage(file);
  } catch (error) {
    throw new DurableUnavailableError(
      `Durable store cannot be opened at ${file}: ${errorText(error)}. No task state was read or written.`,
      { cause: error },
    );
  }
  let harness: Harness;
  try {
    harness = await runtime.durable.Harness.open(
      storage,
      { models: runtime.models, registry: runtime.registry },
      runtime.context,
    );
  } catch (error) {
    throw new DurableUnavailableError(
      `Durable store cannot be opened at ${file}: ${errorText(error)}. No task state was read or written.`,
      { cause: error },
    );
  }
  let root: any;
  try {
    root = await harness.root(runtime.context);
    // Scheduling on, so a task a crash cut off is counted instead of silently replayed later.
    harness.resume();
  } catch (error) {
    try {
      await harness.close(runtime.context);
    } catch {
      // the close failure is the same wall the open hit; report the open
    }
    throw new DurableUnavailableError(
      `Durable store cannot be opened at ${file}: ${errorText(error)}. No task state was read or written.`,
      { cause: error },
    );
  }
  return { scopeDir, file, harness, root, runtime };
}

/** Lazy singleton per scope dir; a failed open is forgotten so the next call reports it again. */
export function storeFor(scopeDir: string): Promise<ScopeStore> {
  const key = resolveScopeDir(scopeDir);
  let entry = stores.get(key);
  if (!entry) {
    entry = openStore(key);
    stores.set(key, entry);
    entry.catch(() => {
      if (stores.get(key) === entry) stores.delete(key);
    });
  }
  return entry;
}

/**
 * Close every open store. `close()` is not a commit: committed work is already stored, so a
 * ramping task is simply resumed by the next process. Session shutdown calls this.
 */
export async function closeStores(): Promise<void> {
  const entries = [...stores.entries()];
  stores.clear();
  for (const [, entry] of entries) {
    try {
      const store = await entry;
      await store.harness.close(store.runtime.context);
    } catch {
      // a store that never opened has nothing to close; a close failure cannot undo a commit
    }
  }
}
