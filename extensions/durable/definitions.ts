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
/**
 * A role's verdict. `sessionTaskId` names the `factory.role` task that produced it: an approval
 * without a terminal session receipt is not evidence, so the gate reads the session, not the
 * self-reported approval.
 */
export type LedgerApproval = { role: ApprovalRole; commit: string; ok: boolean; sessionTaskId: number };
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
/** How a role session was launched: attempted nested, or handed to the head as a direct launch. */
export type RoleLaunch = "attempting" | "nested" | "handoff";
/** One `launchAgent` call: a durable `factory.role` task linked to the factory task's anchor. */
export type LedgerSession = {
  role: string;
  /** Numeric id of the `factory.role` task that records this role's run. */
  taskId: number;
  at: string;
  /** The task's recorded lane path when the session opened, so the worker's tree is on the record. */
  lane: string | null;
  launch: RoleLaunch;
};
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
  approvals: LedgerApproval[];
  check: LedgerCheck | null;
  /** Base branch the task was opened from: recorded on the first lane open, never silently changed. */
  baseBranch: string | null;
  /** The task's one lane record, or null before a lane is opened or discovered. */
  lane: LedgerLane | null;
  commit: string | null;
  /** Every role session this factory task opened, in dispatch order. Duplicates are kept. */
  sessions: LedgerSession[];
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
export const ROLE_TASK_KIND = "factory.role";
export const ROLE_SETTLE_SIGNAL = "factory.role.settle";
export const LEDGER_VERSION = 1;

export type FactoryTaskInput = { taskId: string };
export type FactoryTaskState = { phase: "live" } | { phase: "settle" };
export type FactoryTaskResult = { status: TaskStatus } | null;

/**
 * A role session's settle signal. A completed session records `{ role, commit, ok }` when it
 * rendered a verdict; a session closed by a terminal task or by cleanup records only the close,
 * so closing a session can never manufacture the verdict the gate reads as evidence. An aborted
 * one records why it closed (the factory task was abandoned, or the session was closed from the
 * outside), so no live session outlives its factory task.
 */
export type RoleSettleValue = {
  role: string;
  close: "completed" | "aborted";
  commit?: string;
  ok?: boolean;
  reason?: string;
};
export type RoleTaskInput = { taskId: string; role: string; lane: string | null; at: string; anchorTaskId: number | null };
export type RoleTaskState = { phase: "live" } | { phase: "settle" };
export type RoleTaskResult = { role: string; commit: string | null; ok: boolean | null } | null;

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

/** Roles a task launched, in first-launch order, deduplicated: the label the gate still prints. */
export function taskRoles(task: Pick<LedgerTask, "sessions">): string[] {
  return [...new Set(task.sessions.map((session) => session.role))];
}

/**
 * The session whose verdict is a role's last word: the newest session recorded for that role.
 * recordApproval closes that session, so the gate must judge the same one; an approval that
 * names an older session is evidence a later role run has superseded.
 */
export function newestSessionForRole(task: Pick<LedgerTask, "sessions">, role: string): LedgerSession | null {
  return task.sessions.filter((session) => session.role === role).at(-1) ?? null;
}

/** A fresh task record, before any tool has touched it. */
export function emptyLedgerTask(now: string): LedgerTask {
  return {
    status: "running",
    size: null,
    why: null,
    approvals: [],
    check: null,
    baseBranch: null,
    lane: null,
    commit: null,
    sessions: [],
    blocker: null,
    anchorTaskId: null,
    updatedAt: now,
  };
}

export type FactoryDefinitions = {
  ledger: ConversationDocToken<FactoryLedger>;
  task: Task<FactoryTaskInput, FactoryTaskState, FactoryTaskResult, object>;
  settle: SignalToken<{ status: string }>;
  role: Task<RoleTaskInput, RoleTaskState, RoleTaskResult, object>;
  roleSettle: SignalToken<RoleSettleValue>;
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
  const roleSettle = durable.defineSignal({
    name: ROLE_SETTLE_SIGNAL,
    version: 1,
    schema: {
      type: "object",
      properties: {
        role: { type: "string" },
        close: { type: "string", enum: ["completed", "aborted"] },
        commit: { type: "string" },
        ok: { type: "boolean" },
        reason: { type: "string" },
      },
      required: ["role", "close"],
      additionalProperties: false,
    },
  });
  // A worker role: one task per `launchAgent` call. It owns no process while live: the live
  // phase commits a signal-only sleep, and the settle phase records the delivered close.
  const role = durable.defineTask({
    name: ROLE_TASK_KIND,
    version: 1,
    initial: () => ({ phase: "live" }),
    phases: {
      live: (_task: unknown, runtime: any, context: any) =>
        runtime.commit(
          () => ({
            status: "sleeping",
            signals: [roleSettle.key("settle")],
            checkpoint: { phase: "settle" },
          }),
          context,
        ),
      settle: async (_task: unknown, runtime: any, context: any) => {
        const received = await runtime.readSignal(roleSettle, "settle", context);
        const value = received && "value" in received ? (received.value as RoleSettleValue) : null;
        if (!value) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: { status: "aborted", reason: "role session settled without a signal" },
            }),
            context,
          );
          return;
        }
        if (value.close === "aborted") {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: { status: "aborted", reason: value.reason ?? "role session closed" },
            }),
            context,
          );
          return;
        }
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: {
              status: "completed",
              result: { role: value.role, commit: value.commit ?? null, ok: value.ok ?? null },
            },
          }),
          context,
        );
      },
    },
    abort: (_task: unknown, runtime: any, context: any) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "role session aborted" } }),
        context,
      ),
  });
  return { ledger, task, settle, role, roleSettle };
}
