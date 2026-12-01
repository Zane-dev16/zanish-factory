import type { ConversationDocToken, SignalToken, Task } from "@earendil-works/pi-durable";

/**
 * Factory task state, stored as one typed document on the scope's ledger conversation.
 * Per-task lifecycle, lane, check, author session, cold review verdict, and event list live
 * here. `blocker`, `anchorTaskId`, and `updatedAt` are bookkeeping the tools read: the blocker
 * is the persisted human request, the anchor names the durable `factory.task` that tracks this
 * task's lifecycle.
 */
export type TaskStatus = "running" | "verifying" | "reviewing" | "merged" | "abandoned" | "paused";
export type TaskSize = "small" | "architecture";
/**
 * One axis of a cold review: whether it passed and the findings/evidence that justify it.
 * Standards findings cite `file:line`; Spec findings cite the requirement they judged.
 */
export type ReviewAxis = {
  ok: boolean;
  findings: string;
};
/**
 * Cold review verdict on an exact commit. `reviewerSessionId` names the fresh reviewer context
 * that issued it; the merge gate refuses any verdict whose session matches the task's author
 * session (`authorSessionId`) or has no distinct reviewer session identity. `standards` and
 * `spec` carry independent per-axis judgements: both must pass for approval, and a verdict
 * without them never approves.
 */
export type LedgerReview = {
  commit: string;
  ok: boolean;
  reviewerSessionId: string;
  at: string;
  standards?: ReviewAxis;
  spec?: ReviewAxis;
  summary?: string;
};
export type LedgerCheck = {
  command: string;
  cwd: string;
  commit: string;
  exitCode: number;
  ok: boolean;
  at: string;
  summary: string;
};
export type LedgerBlocker = { what: string; why: string; needed: string; next: string } | null;
/** A lane directory is live, while the branch survives without it, or released after cleanup. */
export type LaneState = "live" | "dead" | "removed";
/**
 * The one authoritative record of the worktree a task owns: its path and branch, the base it was
 * opened from, the last tip observed, and whether the directory is still that worktree.
 */
export type LedgerLane = {
  path: string;
  branch: string;
  baseBranch: string | null;
  baseCommit: string | null;
  tip: string | null;
  state: LaneState;
  at: string;
};
export type LedgerTask = {
  status: TaskStatus;
  size: TaskSize | null;
  why: string | null;
  /** Session that authored the candidate commit; cold review must come from a different session. */
  authorSessionId: string | null;
  /** Cold review verdict from a fresh reviewer context on an exact commit. */
  review: LedgerReview | null;
  check: LedgerCheck | null;
  /** Base branch the task was opened from: recorded on the first lane open, never silently changed. */
  baseBranch: string | null;
  /** The task's one lane record, or null before a lane is opened or discovered. */
  lane: LedgerLane | null;
  commit: string | null;
  blocker: LedgerBlocker;
  /** Durable `factory.task` tracking this factory task; null until the record is first written. */
  anchorTaskId: number | null;
  updatedAt: string;
};
export type LedgerEvent = { at: string; taskId: string; kind: string; commit?: string; note?: string };
export type FactoryLedger = { tasks: Record<string, LedgerTask>; events: LedgerEvent[] };

/** The ledger kind, exported for the gate so it can name the document kind it expects. */
export const LEDGER_KIND = "factory.ledger";
export const FACTORY_TASK_KIND = "factory.task";
export const SETTLE_SIGNAL = "factory.settle";
export const LEDGER_VERSION = 1;

export type FactoryTaskInput = { taskId: string };
export type FactoryTaskState = { phase: "live" } | { phase: "settle" };
export type FactoryTaskResult = { status: TaskStatus } | null;

/**
 * Everything pi-durable hands a task handler is structurally typed; the durable module
 * imports the package lazily (fail closed with an install line when it is missing), so the
 * definition builders take the loaded module instead of a static import.
 */
export type DurableModule = {
  defineDoc: (definition: any) => ConversationDocToken<FactoryLedger>;
  defineTask: (definition: any) => any;
  defineSignal: (definition: any) => SignalToken<any>;
};

/** A fresh task record, before any tool has touched it. */
export function emptyLedgerTask(now: string): LedgerTask {
  return {
    status: "running",
    size: null,
    why: null,
    authorSessionId: null,
    review: null,
    check: null,
    baseBranch: null,
    lane: null,
    commit: null,
    blocker: null,
    anchorTaskId: null,
    updatedAt: now,
  };
}

export type FactoryDefinitions = {
  ledger: ConversationDocToken<FactoryLedger>;
  task: Task<FactoryTaskInput, FactoryTaskState, FactoryTaskResult, object>;
  settle: SignalToken<{ status: string }>;
};

/**
 * Define the ledger document, the factory task, and the settle signal once per process.
 * `factory.task` parks in a signal-only sleep while its factory task is live: no deadline,
 * so it holds no process and no timer, and the tool that settles the factory task delivers
 * the signal in the same commit that records the new status.
 */
export function defineFactoryDefinitions(durable: DurableModule): FactoryDefinitions {
  const ledger = durable.defineDoc({
    kind: LEDGER_KIND,
    version: LEDGER_VERSION,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ tasks: {}, events: [] }),
    // Edits are small deltas replayable from the initial value: no full-value checkpoint per
    // commit, so the store grows with the number of events, not with the ledger size.
    checkpointWhen: () => false,
  });
  const settle = durable.defineSignal({
    name: SETTLE_SIGNAL,
    version: 1,
    schema: {
      type: "object",
      properties: { status: { type: "string" } },
      required: ["status"],
      additionalProperties: false,
    },
  });
  const task = durable.defineTask({
    name: FACTORY_TASK_KIND,
    version: 1,
    initial: () => ({ phase: "live" }),
    phases: {
      live: (_task: unknown, runtime: any, context: any) =>
        runtime.commit(
          () => ({
            status: "sleeping",
            signals: [settle.key("settle")],
            checkpoint: { phase: "settle" },
          }),
          context,
        ),
      settle: async (_task: unknown, runtime: any, context: any) => {
        const received = await runtime.readSignal(settle, "settle", context);
        const status = received && "value" in received ? received.value.status : null;
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: status ? { status } : null } }),
          context,
        );
      },
    },
    abort: (_task: unknown, runtime: any, context: any) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });
  return { ledger, task, settle };
}
