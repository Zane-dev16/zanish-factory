import type { LedgerEvent, LedgerTask, FactoryLedger, TaskStatus } from "./definitions.ts";
import { emptyLedgerTask } from "./definitions.ts";
import { storeFor, resolveScopeDir, storePath, DurableUnavailableError, INSTALL_LINE, closeStores } from "./store.ts";

/**
 * Ledger operations. Every mutating factory tool goes through `updateTask`, which writes the
 * ledger document, the task entry, its anchor task, and the event in ONE `conversation.commit`:
 * a status, an approval, the event, and the anchor settle either all land or none do.
 */
export type { LedgerApproval, LedgerBlocker, LedgerCheck, LedgerEvent, LedgerTask, FactoryLedger, TaskStatus, TaskSize, ApprovalRole } from "./definitions.ts";
export { DurableUnavailableError, INSTALL_LINE, closeStores, resolveScopeDir, storeFor, storePath };

export type LedgerSnapshot = FactoryLedger;

export type TaskChange = (task: LedgerTask) => void | Promise<void>;
export type TaskEvent = { kind: string; commit?: string | null; note?: string };
export type UpdateOptions = {
  /** Event appended to the ledger list in the same commit. */
  event?: TaskEvent;
  /** Status delivered to the anchor task in the same commit; the anchor then completes. */
  settle?: TaskStatus;
};
export type UpdateResult = { task: LedgerTask; eventCount: number };

const TERMINAL_STATUSES = new Set(["merged", "abandoned"]);

function nowIso(): string {
  return new Date().toISOString();
}

// Drafts are Chord proxies with their own ops; a commit result is handed back as plain JSON.
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Committed ledger for a scope; an untouched scope reads as the empty ledger, writing nothing. */
export async function readLedger(scopeDir: string): Promise<LedgerSnapshot> {
  const store = await storeFor(scopeDir);
  const snapshot = await store.harness.snapshot(store.runtime.definitions.ledger, store.root.id, store.runtime.context);
  return snapshot ? clone(snapshot as FactoryLedger) : { tasks: {}, events: [] };
}

export async function readTask(scopeDir: string, taskId: string): Promise<LedgerTask | null> {
  const ledger = await readLedger(scopeDir);
  return ledger.tasks[taskId] ?? null;
}

/** How many ledger events a task has; the old `<id>.md` line count, now read from the ledger. */
export function taskEventCount(ledger: LedgerSnapshot, taskId: string): number {
  return ledger.events.filter((event) => event.taskId === taskId).length;
}

/** LogLine: "- <time> | <event> | <commit>", plus " | <note>" when the event carries one. */
export function formatEvent(event: LedgerEvent): string {
  const commit = event.commit && event.commit !== "" ? event.commit : "-";
  const note = event.note ? ` | ${event.note}` : "";
  return `- ${event.at} | ${event.kind} | ${commit}${note}`;
}

/** Resume tail: the last `n` ledger events of one task, newest last, as the old log tail read. */
export function eventTail(ledger: LedgerSnapshot, taskId: string, n = 20): string {
  const lines = ledger.events.filter((event) => event.taskId === taskId).slice(-n).map(formatEvent);
  return lines.length ? lines.join("\n") : "(empty log)";
}

/**
 * Apply `change` to one task in a single commit: the ledger write, the anchor creation when the
 * task is new, the optional settle signal, and the optional event are stored together. The
 * callback runs against the transaction's own draft, so it reads what the commit will write.
 */
export async function updateTask(
  scopeDir: string,
  taskId: string,
  change: TaskChange,
  options: UpdateOptions = {},
): Promise<UpdateResult> {
  const store = await storeFor(scopeDir);
  const { ledger, task: factoryTask, settle } = store.runtime.definitions;
  return store.root.commit(
    async (tx: any) => {
      const doc = (await tx.doc(ledger, store.root.id)) as FactoryLedger;
      // Assign, then read back through the draft: only the draft proxy records ops, so mutating
      // a locally built object would be visible now and gone after the next open.
      if (!doc.tasks[taskId]) doc.tasks[taskId] = emptyLedgerTask(nowIso());
      const task = doc.tasks[taskId];
      // A terminal anchor cannot be revived, so a task moved back out of a terminal status gets
      // a new one. The record is read before any table write, as tx.signal() requires.
      const anchor = task.anchorTaskId ? await tx.task(task.anchorTaskId) : undefined;
      const anchorTerminal = anchor?.state?.status === "terminal";
      // tx.signal() reads the task table, so it must run before this commit's first table write.
      if (options.settle && task.anchorTaskId && !anchorTerminal) {
        try {
          await tx.signal(task.anchorTaskId, settle, "settle", { status: options.settle });
        } catch {
          // an anchor that is already terminal refuses the signal; the ledger write still stands
        }
      }
      await change(task);
      task.updatedAt = nowIso();
      let createdAnchor: number | null = null;
      if (!task.anchorTaskId || (anchorTerminal && !TERMINAL_STATUSES.has(task.status))) {
        task.anchorTaskId = await tx.createTask(factoryTask, { taskId }, { ownership: { kind: "conversation" } });
        createdAnchor = task.anchorTaskId;
      }
      if (options.event) {
        doc.events.push({
          at: task.updatedAt,
          taskId,
          kind: options.event.kind,
          ...(options.event.commit ? { commit: options.event.commit } : {}),
          ...(options.event.note ? { note: options.event.note } : {}),
        });
      }
      return { task: clone(task), eventCount: taskEventCount(doc, taskId), createdAnchor };
    },
    store.runtime.context,
  ).then(async (result: UpdateResult & { createdAnchor?: number | null }) => {
    // A settle that created its anchor in this commit cannot signal it in the same commit
    // (tx.signal() reads the table first), so it delivers the signal in a commit of its own.
    if (options.settle && result.createdAnchor) {
      try {
        await store.harness.signal(result.createdAnchor, settle, "settle", { status: options.settle }, store.runtime.context);
      } catch {
        // the anchor is already terminal or gone; the ledger status stands either way
      }
    }
    return { task: result.task, eventCount: result.eventCount };
  });
}
