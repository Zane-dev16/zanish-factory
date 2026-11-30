import type {
  FactoryDefinitions,
  FactoryLedger,
  LedgerEvent,
  LedgerSession,
  LedgerTask,
  RoleLaunch,
  RoleSettleValue,
  TaskStatus,
} from "./definitions.ts";
import { emptyLedgerTask, newestSessionForRole, taskRoles, ROLE_TASK_KIND } from "./definitions.ts";
import { storeFor, resolveScopeDir, storePath, DurableUnavailableError, INSTALL_LINE, closeStores } from "./store.ts";

/**
 * Ledger operations. Every mutating factory tool goes through `updateTask`, which writes the
 * ledger document, the task entry, its anchor task, and the event in ONE `conversation.commit`:
 * a status, an approval, the event, and the anchor settle either all land or none do.
 *
 * Mapping: the head is the scope ledger conversation; a task's lane is its recorded worktree;
 * a worker role is one `factory.role` task owned by the task's `factory.task` anchor.
 */
export type { LedgerApproval, LedgerBlocker, LedgerCheck, LedgerEvent, LedgerTask, FactoryLedger, TaskStatus, TaskSize, ApprovalRole, LedgerSession, RoleLaunch, RoleSettleValue } from "./definitions.ts";
export { DurableUnavailableError, INSTALL_LINE, ROLE_TASK_KIND, closeStores, newestSessionForRole, resolveScopeDir, storeFor, storePath, taskRoles };

export type LedgerSnapshot = FactoryLedger;

export type TaskChangeContext = {
  /** The commit's transaction, so a change can create owned work before the commit closes. */
  tx: any;
  /** Live `factory.task` anchor for this commit; role sessions attach to it as owned children. */
  anchorTaskId: number;
  roleTask: FactoryDefinitions["role"];
};
export type TaskChange = (task: LedgerTask, context: TaskChangeContext) => void | Promise<void>;
export type TaskEvent = { kind: string; commit?: string | null; note?: string };
/** One live role session to settle in this commit, carrying the value its own task records. */
export type SessionSignal = { taskId: number; value: RoleSettleValue };
export type UpdateOptions = {
  /** Event appended to the ledger list in the same commit. */
  event?: TaskEvent;
  /** Status delivered to the anchor task in the same commit; the anchor then completes. */
  settle?: TaskStatus;
  /** Settle this role session in the same commit (recordApproval). A terminal one is kept as is. */
  settleSession?: SessionSignal | SessionSignal[];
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

/**
 * A ledger written by an earlier factory may lack `sessions`, `baseBranch`, or `lane`, and a
 * ledger from before durable sessions may still carry `dispatched` or a bare `worktreePath`.
 * The old keys are deleted, never revived: the lane record is the only location source, and a
 * pre-session approval stays unreceipted so the merge gate refuses it.
 */
function normalizeTask(task: LedgerTask): void {
  if (!Array.isArray(task.sessions)) task.sessions = [];
  if (typeof task.baseBranch !== "string") task.baseBranch = null;
  if (task.lane === undefined) task.lane = null;
  // The legacy keys are optional members, so no cast is needed to delete them from a live record.
  const legacy: LedgerTask & { dispatched?: unknown; worktreePath?: unknown } = task;
  delete legacy.dispatched;
  delete legacy.worktreePath;
}

/** Committed ledger for a scope; an untouched scope reads as the empty ledger, writing nothing. */
export async function readLedger(scopeDir: string): Promise<LedgerSnapshot> {
  const store = await storeFor(scopeDir);
  const snapshot = await store.harness.snapshot(store.runtime.definitions.ledger, store.root.id, store.runtime.context);
  const ledger = snapshot ? clone(snapshot as FactoryLedger) : { tasks: {}, events: [] };
  if (!ledger.tasks) ledger.tasks = {};
  for (const task of Object.values(ledger.tasks)) normalizeTask(task);
  return ledger;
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
 * task is new, the optional anchor settle, the optional role-session settles, and the optional
 * event are stored together. The callback runs against the transaction's own draft, so it reads
 * what the commit will write, and it may create owned work (a role session) under the anchor.
 */
export async function updateTask(
  scopeDir: string,
  taskId: string,
  change: TaskChange,
  options: UpdateOptions = {},
): Promise<UpdateResult> {
  const store = await storeFor(scopeDir);
  const { ledger, task: factoryTask, settle, role: roleTask, roleSettle } = store.runtime.definitions;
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
      // Create the anchor before the change, so the change can attach owned work to it. The
      // revival branch is also re-checked after the change: a task moved out of a terminal status
      // needs its new anchor, and that decision depends on the status the change writes.
      const anchorNeedsCreate = !task.anchorTaskId || (anchorTerminal && !TERMINAL_STATUSES.has(task.status));
      // tx.signal() stages a table write, so every target is read first and every delivery is
      // issued before any other table write. Concurrent delivery is what lets several sessions
      // close in this one commit (front-loaded via Promise.all, as tx.signal() itself notes).
      const targets: { taskId: number; token: any; key: string; value: unknown }[] = [];
      if (options.settle && task.anchorTaskId && !anchorTerminal)
        targets.push({ taskId: task.anchorTaskId, token: settle, key: "settle", value: { status: options.settle } });
      if (options.settleSession) {
        const sessions = Array.isArray(options.settleSession) ? options.settleSession : [options.settleSession];
        for (const session of sessions)
          targets.push({ taskId: session.taskId, token: roleSettle, key: "settle", value: session.value });
      }
      // A terminal factory task closes its live role sessions in this commit. The close is not a
      // verdict: only recordApproval records one, so a session still live at merge is closed
      // without a commit or ok and can never back an approval for work it never judged.
      if (options.settle === "merged" || options.settle === "abandoned") {
        for (const session of task.sessions) {
          const value: RoleSettleValue =
            options.settle === "merged"
              ? { role: session.role, close: "completed" }
              : { role: session.role, close: "aborted", reason: "task abandoned" };
          targets.push({ taskId: session.taskId, token: roleSettle, key: "settle", value });
        }
      }
      if (targets.length) {
        const records = await Promise.all(targets.map((target) => tx.task(target.taskId)));
        const live = targets.filter((_target, index) => {
          const record = records[index];
          return (
            record !== undefined &&
            record.state.status !== "terminal" &&
            record.state.status !== "completing" &&
            !record.abortRequested
          );
        });
        // A target that closed between the read and this commit is skipped, not an error: the
        // ledger write still stands and a re-approval keeps its durable receipt.
        await Promise.all(live.map((target) => tx.signal(target.taskId, target.token, target.key, target.value).catch(() => null)));
      }
      let createdAnchor: number | null = null;
      if (anchorNeedsCreate) {
        task.anchorTaskId = await tx.createTask(factoryTask, { taskId }, { ownership: { kind: "conversation" } });
        createdAnchor = task.anchorTaskId;
      }
      await change(task, { tx, anchorTaskId: task.anchorTaskId as number, roleTask });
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
}

export type CreatedRoleSession = { task: LedgerTask; session: LedgerSession };

/**
 * The creation-time input a role session was opened with: it names the factory task and role the
 * session belongs to, so a receipt cannot be borrowed across tasks.
 */
export type SessionInput = { taskId: string | null; role: string | null; lane: string | null; anchorTaskId: number | null };

/** One committed `factory.role` task record, as the gate reads a session receipt. */
export type SessionSnapshot = {
  taskId: number;
  kind: string | null;
  status: string | null;
  abortRequested: boolean;
  /** The owning task: the factory task's durable anchor the session was created under. */
  owner: number | null;
  /** The task and role this session was opened for; null when the record carries no input. */
  input: SessionInput | null;
  outcome: { status?: string; result?: { role?: string; commit?: string | null; ok?: boolean | null } | null; reason?: string; error?: { message?: string } } | null;
};

/**
 * Read one role session's committed record. Returns null when the task no longer exists; a
 * session the ledger references but the store cannot produce is not a receipt.
 */
export async function readSession(scopeDir: string, sessionTaskId: number): Promise<SessionSnapshot | null> {
  const store = await storeFor(scopeDir);
  // SAFETY: the runtime's task ids are branded numbers; this value is the id the ledger stored.
  const record = await store.harness.getTask(sessionTaskId as any, store.runtime.context);
  if (!record) return null;
  const state = record.state ?? {};
  // SAFETY: the input is the JSON the role definition was created with; each field is narrowed
  // below instead of trusting the declared input type.
  const rawInput = (record as any).input ?? null;
  const input: SessionInput | null =
    rawInput && typeof rawInput === "object"
      ? {
          taskId: typeof rawInput.taskId === "string" ? rawInput.taskId : null,
          role: typeof rawInput.role === "string" ? rawInput.role : null,
          lane: typeof rawInput.lane === "string" ? rawInput.lane : null,
          anchorTaskId: typeof rawInput.anchorTaskId === "number" ? rawInput.anchorTaskId : null,
        }
      : null;
  // SAFETY: the outcome is a discriminated runtime union whose shape the tool writes; each
  // field is narrowed below instead of trusting the declared result type.
  const raw = (state as any).outcome ?? null;
  const outcome = raw
    ? {
        status: typeof raw.status === "string" ? raw.status : undefined,
        result:
          raw.result && typeof raw.result === "object"
            ? {
                role: typeof raw.result.role === "string" ? raw.result.role : undefined,
                commit: typeof raw.result.commit === "string" ? raw.result.commit : null,
                ok: typeof raw.result.ok === "boolean" ? raw.result.ok : null,
              }
            : null,
        reason: typeof raw.reason === "string" ? raw.reason : undefined,
        error: raw.error && typeof raw.error.message === "string" ? { message: raw.error.message } : undefined,
      }
    : null;
  return {
    taskId: sessionTaskId,
    kind: record.kind ?? null,
    status: state.status ?? null,
    abortRequested: record.abortRequested === true,
    // SAFETY: the owner is the branded numeric id of the owning task, read as plain data here.
    owner: typeof record.owner === "number" ? record.owner : null,
    input,
    outcome,
  };
}

/**
 * Wait (bounded) for a settled role session to reach its terminal receipt. The settle signal is
 * committed with the approval; the scheduler transitions the task on its next pass, so a gate
 * call made right after the approval would otherwise refuse a receipt that is about to exist.
 * A timeout returns the last observed session: the approval still stands, the gate still refuses.
 */
export async function waitForSessionTerminal(
  scopeDir: string,
  sessionTaskId: number,
  timeoutMs = 2000,
): Promise<SessionSnapshot | null> {
  const deadline = Date.now() + timeoutMs;
  let session = await readSession(scopeDir, sessionTaskId);
  while (session && session.status !== "terminal" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    session = await readSession(scopeDir, sessionTaskId);
  }
  return session;
}

/**
 * The note a timed-out approval carries. The settle signal is committed with the approval, so the
 * session is about to reach terminal; until it does, the approval stands and the merge gate still
 * refuses it. Empty for a terminal session (the normal case).
 */
export function unsettledReceiptNote(session: SessionSnapshot | null, timeoutMs: number): string {
  if (session && session.status === "terminal") return "";
  const id = session ? String(session.taskId) : "unknown";
  return `Role session ${id} was still unsettled after ${timeoutMs} ms, so the approval is recorded while the merge gate refuses it until that session is terminal (fail-closed).`;
}

/**
 * Open one role session for a `launchAgent` call: a `factory.role` task owned by the factory
 * task's live anchor, recorded on the ledger task in the same commit. The session exists before
 * the spawn attempt, so a failed spawn still leaves the role legally dispatched.
 */
export async function createRoleSession(
  scopeDir: string,
  taskId: string,
  role: string,
  lane: string | null,
  launch: RoleLaunch,
): Promise<CreatedRoleSession> {
  const at = nowIso();
  let session: LedgerSession | null = null;
  const result = await updateTask(scopeDir, taskId, async (task, context) => {
    const roleTaskId = await context.tx.createTask(
      context.roleTask,
      { taskId, role, lane, at, anchorTaskId: context.anchorTaskId },
      { ownership: { kind: "task", taskId: context.anchorTaskId } },
    );
    session = { role, taskId: roleTaskId, at, lane, launch };
    task.sessions.push(session);
  });
  if (!session) throw new Error(`No role session was created for "${taskId}" (${role}).`);
  return { task: result.task, session };
}

/** Record how a session was delivered: a nested spawn, or the direct launch handed to the head. */
export async function markRoleSessionLaunch(
  scopeDir: string,
  taskId: string,
  sessionTaskId: number,
  launch: RoleLaunch,
): Promise<void> {
  await updateTask(scopeDir, taskId, (task) => {
    const session = task.sessions.find((entry) => entry.taskId === sessionTaskId);
    if (session) session.launch = launch;
  });
}
