import type { ConversationDocToken, SignalToken, Task } from "@earendil-works/pi-durable";

/**
 * Factory task state, stored as one typed document on the scope's ledger conversation.
 * The shape is the plan's FactoryLedger v1: per-task lifecycle and gate inputs plus one
 * event list (it replaces the old per-task .md logs). `blocker`, `anchorTaskId`, and
 * `updatedAt` are bookkeeping the tools read: the blocker is the persisted human request,
 * the anchor names the durable `factory.task` that tracks this task's lifecycle.
 */
export type TaskStatus = "running" | "verifying" | "reviewing" | "merged" | "abandoned" | "paused";
export type TaskSize = "small" | "architecture";
export type ApprovalRole = "reviewer" | "verifier" | "docs-updater";
export type LedgerApproval = { role: ApprovalRole; commit: string; ok: boolean };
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
export type LedgerTask = {
  status: TaskStatus;
  size: TaskSize | null;
  why: string | null;
  planPath: string | null;
  approvals: LedgerApproval[];
  check: LedgerCheck | null;
  worktreePath: string | null;
  commit: string | null;
  /** Temporary latch for this ticket; role tasks replace it in durable-dispatch. */
  dispatched: string[];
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
  defineTask: (definition: any) => Task<FactoryTaskInput, FactoryTaskState, FactoryTaskResult, object>;
  defineSignal: (definition: any) => SignalToken<{ status: string }>;
};

/** A fresh task record, before any tool has touched it. */
export function emptyLedgerTask(now: string): LedgerTask {
  return {
    status: "running",
    size: null,
    why: null,
    planPath: null,
    approvals: [],
    check: null,
    worktreePath: null,
    commit: null,
    dispatched: [],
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
