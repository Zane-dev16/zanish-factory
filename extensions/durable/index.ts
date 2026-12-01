import type {
  FactoryLedger,
  LedgerEvent,
  LedgerReview,
  LedgerTask,
  TaskStatus,
} from "./definitions.ts";
import { emptyLedgerTask } from "./definitions.ts";
import {
  storeFor,
  resolveScopeDir,
  storePath,
  DurableUnavailableError,
  INSTALL_LINE,
  closeStores,
  runInScope,
} from "./store.ts";

/**
 * Ledger operations. Every mutating factory tool goes through `updateTask`, which writes the
 * ledger document, the task entry, its anchor task, and the event in ONE `conversation.commit`:
 * a status, a review verdict, the event, and the anchor settle either all land or none do.
 *
 * Mapping: the head is the scope ledger conversation; a task's lane is its recorded worktree;
 * each factory task owns one `factory.task` anchor.
 */
export type { LedgerBlocker, LedgerCheck, LedgerEvent, LedgerReview, LedgerTask, FactoryLedger, ReviewAxis, TaskStatus, TaskSize } from "./definitions.ts";
export { DurableUnavailableError, INSTALL_LINE, closeStores, resolveScopeDir, runInScope, storeFor, storePath };

export type LedgerSnapshot = FactoryLedger;

export type TaskChangeContext = {
  /** The commit's transaction, so a change can create owned work before the commit closes. */
  tx: any;
  /** Live `factory.task` anchor for this commit. */
  anchorTaskId: number;
};
export type TaskChange = (task: LedgerTask, context: TaskChangeContext) => void | Promise<void>;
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

// Drafts are Chord proxies with their own ops; JSON round-trips them into plain data. The input
// is always JSON.stringify's own output, but a non-plain value is reported instead of escaping
// as a parser error.
function clone<T>(value: T): T {
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch (error) {
    throw new Error(`Factory ledger value is not plain JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Keep only well-formed two-axis verdicts; a malformed axis is dropped, never repaired. */
function normalizeReview(review: LedgerReview | null): void {
  if (!review) return;
  // Reviews written before the two-axis gate have no `standards`/`spec`; they stay absent so
  // `checkColdReview` refuses them instead of treating a legacy combined `ok` as approval. A
  // malformed axis is dropped for the same reason: without both axes with findings, no approval.
  for (const axis of ["standards", "spec"] as const) {
    const value = review[axis];
    if (value === undefined) continue;
    if (
      typeof value !== "object" ||
      value === null ||
      typeof value.ok !== "boolean" ||
      typeof value.findings !== "string" ||
      value.findings.trim().length === 0
    ) {
      review[axis] = undefined;
    }
  }
}

/**
 * A ledger written by an earlier factory may lack `authorSessionId`, `review`, `baseBranch`, or
 * `lane`, and may still carry deleted legacy keys (`dispatched`, `worktreePath`, `sessions`,
 * `approvals`). Old keys are deleted, never revived: the lane record is the only location source,
 * and an old role approval never substitutes for a cold-context review verdict.
 */
function normalizeTask(task: LedgerTask): void {
  if (typeof task.baseBranch !== "string") task.baseBranch = null;
  if (task.lane === undefined) task.lane = null;
  if (typeof task.authorSessionId !== "string") task.authorSessionId = null;
  if (task.review === undefined) task.review = null;
  normalizeReview(task.review);
  const legacy: LedgerTask & { dispatched?: unknown; worktreePath?: unknown; sessions?: unknown; approvals?: unknown } = task;
  delete legacy.dispatched;
  delete legacy.worktreePath;
  delete legacy.sessions;
  delete legacy.approvals;
}

/** Committed ledger for a scope; an untouched scope reads as the empty ledger, writing nothing. */
export async function readLedger(scopeDir: string): Promise<LedgerSnapshot> {
  return runInScope(scopeDir, async () => {
    const store = await storeFor(scopeDir);
    const snapshot = await store.harness.snapshot(store.runtime.definitions.ledger, store.root.id, store.runtime.context);
    const ledger = snapshot ? clone(snapshot as FactoryLedger) : { tasks: {}, events: [] };
    if (!ledger.tasks) ledger.tasks = {};
    for (const task of Object.values(ledger.tasks)) normalizeTask(task);
    return ledger;
  });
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
 * task is new, the optional anchor settle, and the optional event are stored together. The
 * callback runs against the transaction's own draft, so it reads what the commit will write.
 */
export async function updateTask(
  scopeDir: string,
  taskId: string,
  change: TaskChange,
  options: UpdateOptions = {},
): Promise<UpdateResult> {
  return runInScope(scopeDir, async () => {
    const store = await storeFor(scopeDir);
    const { ledger, task: factoryTask, settle } = store.runtime.definitions;
    return store.root.commit(
      async (tx: any) => {
        const doc = (await tx.doc(ledger, store.root.id)) as FactoryLedger;
        // Assign, then read back through the draft: only the draft proxy records ops, so mutating
        // a locally built object would be visible now and gone after the next open.
        if (!doc.tasks[taskId]) doc.tasks[taskId] = emptyLedgerTask(nowIso());
        normalizeTask(doc.tasks[taskId]);
        const task = doc.tasks[taskId];
        // A terminal anchor cannot be revived, so a task moved back out of a terminal status gets
        // a new one. The record is read before any table write, as tx.signal() requires.
        const anchor = task.anchorTaskId ? await tx.task(task.anchorTaskId) : undefined;
        const anchorTerminal = anchor?.state?.status === "terminal";
        const anchorNeedsCreate = !task.anchorTaskId || (anchorTerminal && !TERMINAL_STATUSES.has(task.status));
        if (options.settle && task.anchorTaskId && !anchorTerminal) {
          if (
            anchor !== undefined &&
            anchor.state.status !== "terminal" &&
            anchor.state.status !== "completing" &&
            !anchor.abortRequested
          ) {
            await tx.signal(task.anchorTaskId, settle, "settle", { status: options.settle }).catch(() => null);
          }
        }
        let createdAnchor: number | null = null;
        if (anchorNeedsCreate) {
          task.anchorTaskId = await tx.createTask(factoryTask, { taskId }, { ownership: { kind: "conversation" } });
          createdAnchor = task.anchorTaskId;
        }
        await change(task, { tx, anchorTaskId: task.anchorTaskId as number });
        task.updatedAt = nowIso();
        // The revival branch only applies when this commit did not already create the anchor: a
        // terminal anchor and a status the change writes as live needs a fresh one, once.
        if (!createdAnchor && (!task.anchorTaskId || (anchorTerminal && !TERMINAL_STATUSES.has(task.status)))) {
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
          await store.harness.signal(result.createdAnchor as any, settle, "settle", { status: options.settle }, store.runtime.context);
        } catch {
          // the anchor is already terminal or gone; the ledger status stands either way
        }
      }
      return { task: result.task, eventCount: result.eventCount };
    });
  });
}
