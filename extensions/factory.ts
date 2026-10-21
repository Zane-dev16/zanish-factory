import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type TaskStatus = "running" | "verifying" | "reviewing" | "merged" | "abandoned" | "paused";
type Approval = { role: "reviewer" | "verifier"; commit: string; ok: boolean };
type Blocker = { what: string; why: string; needed: string; next: string } | null;
type Task = {
  status: TaskStatus;
  approvals: Approval[];
  blocker: Blocker;
  commit: string | null;
  needsVerification: boolean;
};
type Agent = { role: string; taskId: string | null };
type FactoryState = { scopeDir: string; tasks: Record<string, Task>; agents: Record<string, Agent> };

function safeQuote(s: string): string {
  return s.replace(/'/g, `'\\''`);
}

function isWorktreePathSafe(worktree: string, _cwd: string): boolean {
  if (!worktree || !worktree.trim()) return false;
  if (/[\n\r]/.test(worktree)) return false;
  return true;
}

const NO_FACTORY = "No factory found in this directory.\nRun /setup-factory to create one.";
const CONFIG_REL = ".pi/factory.json";

function emit(ctx: any, text: string): void {
  if (ctx?.hasUI) ctx.ui.notify(text, "info");
  console.log(text);
}

function configPath(cwd: string): string {
  return path.join(cwd, CONFIG_REL);
}

function factoryExists(cwd: string): boolean {
  try {
    return fs.statSync(configPath(cwd)).isFile();
  } catch {
    return false;
  }
}

const states = new Map<string, FactoryState>();

function getState(scopeDir: string): FactoryState {
  let state = states.get(scopeDir);
  if (!state) {
    state = { scopeDir, tasks: {}, agents: {} };
    states.set(scopeDir, state);
  }
  return state;
}

function getOrCreateTask(state: FactoryState, taskId: string): Task {
  let task = state.tasks[taskId];
  if (!task) {
    task = { status: "running", approvals: [], blocker: null, commit: null, needsVerification: true };
    state.tasks[taskId] = task;
  }
  return task;
}

function requireTask(state: FactoryState, taskId: string): Task | null {
  return state.tasks[taskId] ?? null;
}

// Pause/resume log. LogLine: "- <time> | <event> | <commit>". Git branch and worktree stay the source of truth. The log is only a bookmark.
function safeTaskId(taskId: string): string {
  return taskId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "task";
}

function taskLogPath(cwd: string, taskId: string): string {
  return path.join(cwd, ".pi", "factory", "tasks", `${safeTaskId(taskId)}.md`);
}

function appendTaskLog(cwd: string, taskId: string, event: TaskStatus, commit: string | null): number {
  try {
    const p = taskLogPath(cwd, taskId);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.appendFileSync(p, `- ${new Date().toISOString()} | ${event} | ${commit ?? "-"}\n`);
    return fs.readFileSync(p, "utf-8").split("\n").filter((l) => l.startsWith("- ")).length;
  } catch {
    return 0;
  }
}

function readTaskLogTail(cwd: string, taskId: string, n = 20): string {
  try {
    const lines = fs.readFileSync(taskLogPath(cwd, taskId), "utf-8").split("\n").filter(Boolean);
    return lines.slice(-n).join("\n") || "(empty log)";
  } catch {
    return "(no log yet)";
  }
}

function canMerge(taskId: string, state: FactoryState): { ok: boolean; reason: string } {
  const task = state.tasks[taskId];
  if (!task) return { ok: false, reason: `Unknown task "${taskId}".` };
  if (task.status === "paused") return { ok: false, reason: `Task "${taskId}" is paused. Resume before merging.` };
  if (task.status === "abandoned")
    return { ok: false, reason: `Task "${taskId}" was abandoned. It cannot merge.` };
  if (task.status === "merged") return { ok: false, reason: `Task "${taskId}" already merged.` };
  if (!task.commit) return { ok: false, reason: `Task "${taskId}" has no commit. Nothing to merge.` };
  const review = task.approvals.find((a) => a.role === "reviewer" && a.ok);
  if (!review) return { ok: false, reason: `Task "${taskId}" lacks reviewer approval.` };
  if (review.commit !== task.commit)
    return { ok: false, reason: `Reviewer approval is stale. New commits invalidate it.` };
  if (task.needsVerification) {
    const verify = task.approvals.find((a) => a.role === "verifier" && a.ok);
    if (!verify) return { ok: false, reason: `Task "${taskId}" lacks verifier approval.` };
    if (verify.commit !== task.commit)
      return { ok: false, reason: `Verifier approval is stale. New commits invalidate it.` };
  }
  if (task.blocker)
    return { ok: false, reason: `Task "${taskId}" has an unresolved blocker. Resolve it first.` };
  return { ok: true, reason: `Task "${taskId}" meets the merge gate at ${task.commit}.` };
}

function headInstructions(scopeDir: string, config: string, request: string): string {
  return [
    `You are the factory head agent for ${scopeDir}.`,
    `Factory config: ${config}`,
    `Request: ${request || "(no request given; ask what the user wants)"}`,
    ``,
    `Mechanics. Use the factory tools. launchAgent(taskId, role) spawns a Pi subagent with isolated context. sendMessage(from, to, body) passes the relevant point between agents, not full histories. setStatus(taskId, status) moves lifecycle. canMerge(taskId) checks the merge gate. cleanupTask(taskId) releases resources.`,
    `Code tasks run in isolation. Create a branch per task and a worktree with git worktree add. Open PRs and merge with gh without routine permission prompts.`,
    `Merge gate. Review approval is the minimum. Flows with verification require both reviewer and verifier approvals. Each approval must cover the exact commit merged. New commits invalidate stale approvals. Never report success while required approvals are missing or failures stand.`,
    `Pause sets status paused and blocks merge, leaving work alone. Stop abandons the task and runs cleanup: release worktrees and agents, preserve work still needed, surface incomplete work. Never report completion falsely.`,
  ].join("\n");
}

function textResult(text: string, details?: unknown) {
  return { content: [{ type: "text" as const, text }], details };
}

export default function factory(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "launchAgent",
    label: "Launch agent",
    description:
      "Launch a factory agent for a task via Pi subagent spawning. Roles: head, builder, verifier, reviewer.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Factory task id" }),
      role: Type.String({ minLength: 1, description: "Agent role to launch" }),
      task: Type.String({ minLength: 1, description: "Work description for the agent" }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const state = getState(ctx.cwd);
      const task = getOrCreateTask(state, params.taskId);
      if (task.status === "paused" || task.status === "abandoned")
        return textResult(`Refused: task "${params.taskId}" is ${task.status}.`, { taskId: params.taskId });
      try {
        const outcome = await ctx.executeTool("subagent", { agent: params.role, task: params.task });
        const first = outcome?.content?.[0];
        const out = first && first.type === "text" ? first.text : "(no output)";
        state.agents[`${params.taskId}:${params.role}`] = { role: params.role, taskId: params.taskId };
        return textResult(`Launched ${params.role} for "${params.taskId}": ${out}`, {
          taskId: params.taskId,
          role: params.role,
        });
      } catch {
        state.agents[`${params.taskId}:${params.role}`] = { role: params.role, taskId: params.taskId };
        return textResult(`Subagent tool unavailable. Create agent "${params.role}" manually: ${params.task}`, {
          taskId: params.taskId,
          role: params.role,
        });
      }
    },
  });

  pi.registerTool({
    name: "sendMessage",
    label: "Send message",
    description: "Pass a message between factory agents. Carry the relevant point, not full histories.",
    parameters: Type.Object({
      from: Type.String({ minLength: 1, description: "Sending agent" }),
      to: Type.String({ minLength: 1, description: "Receiving agent" }),
      body: Type.String({ minLength: 1, description: "The relevant point to convey" }),
    }),
    async execute(_id, params) {
      return textResult(`Message from ${params.from} to ${params.to}: ${params.body}`);
    },
  });

  pi.registerTool({
    name: "setStatus",
    label: "Set task status",
    description: "Move a factory task through its lifecycle. Pause blocks merge and leaves work alone.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Factory task id" }),
      status: Type.Union(
        [
          Type.Literal("running"),
          Type.Literal("verifying"),
          Type.Literal("reviewing"),
          Type.Literal("merged"),
          Type.Literal("abandoned"),
          Type.Literal("paused"),
        ],
        { description: "New task status" },
      ),
      commit: Type.Optional(Type.String({ minLength: 1, description: "Branch tip commit" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const state = getState(ctx.cwd);
      const task = requireTask(state, params.taskId);
      if (!task) return textResult(`Unknown task "${params.taskId}".`, { taskId: params.taskId });
      task.status = params.status;
      if (params.commit) task.commit = params.commit;
      if (params.status === "abandoned") task.blocker = null;
      const n = appendTaskLog(ctx.cwd, params.taskId, params.status, task.commit);
      if (params.status === "paused")
        return textResult(
          `Task "${params.taskId}" paused at event-${n} on ${task.commit ?? "no commit"}. Resume: read last 20 log lines plus git log --oneline -5, then continue at the next step.`,
          { taskId: params.taskId, status: params.status },
        );
      if (params.status === "running" && n > 1)
        return textResult(
          `Task "${params.taskId}" resumed. Log tail:\n${readTaskLogTail(ctx.cwd, params.taskId)}\nNext: git log --oneline -5, then continue at the next step.`,
          { taskId: params.taskId, status: params.status },
        );
      return textResult(`Task "${params.taskId}" is now ${params.status}.`, {
        taskId: params.taskId,
        status: params.status,
      });
    },
  });

  pi.registerTool({
    name: "canMerge",
    label: "Check merge gate",
    description:
      "Check whether a task may merge. Review approval is the minimum; verified flows need both approvals on the exact commit.",
    parameters: Type.Object({ taskId: Type.String({ minLength: 1, description: "Factory task id" }) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const gate = canMerge(params.taskId, getState(ctx.cwd));
      return textResult(gate.reason, { taskId: params.taskId, ok: gate.ok });
    },
  });

  pi.registerTool({
    name: "cleanupTask",
    label: "Clean up task",
    description:
      "Release task resources after merge or abandonment. Removes the git worktree, preserves needed work, surfaces incomplete cleanup.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Factory task id" }),
      worktree: Type.Optional(Type.String({ minLength: 1, description: "Worktree path to remove" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const state = getState(ctx.cwd);
      const task = requireTask(state, params.taskId);
      const notes: string[] = [];
      if (params.worktree) {
        if (!isWorktreePathSafe(params.worktree, ctx.cwd))
          return textResult(`Refused: invalid worktree path "${params.worktree}".`, { taskId: params.taskId });
        if (ctx.tools.map((t) => t.name).includes("bash")) {
          const outcome = await ctx.executeTool("bash", {
            command: `git worktree remove --force '${safeQuote(params.worktree)}' || git worktree prune`,
          });
          const first = outcome?.content?.[0];
          notes.push(first && first.type === "text" ? first.text : "worktree removal attempted");
        } else {
          notes.push(`Remove worktree manually: git worktree remove --force '${safeQuote(params.worktree)}'`);
        }
      }
      for (const [key, agent] of Object.entries(state.agents)) {
        if (key.startsWith(`${params.taskId}:`)) {
          delete state.agents[key];
          notes.push(`Released agent ${agent.role}.`);
        }
      }
      if (task && task.status !== "merged") {
        task.status = "abandoned";
        notes.push(`Task "${params.taskId}" abandoned. Incomplete work stays in its branch and worktree.`);
      } else if (task) {
        notes.push(`Task "${params.taskId}" merged. Resources released.`);
      } else {
        notes.push(`Unknown task "${params.taskId}". Released matching agents only.`);
      }
      return textResult(notes.join(" "), { taskId: params.taskId });
    },
  });

  pi.registerCommand("factory", {
    description: "Open the factory head agent for this directory",
    handler: async (args, ctx) => {
      if (!factoryExists(ctx.cwd)) {
        emit(ctx, NO_FACTORY);
        return;
      }
      let config: string;
      try {
        config = fs.readFileSync(configPath(ctx.cwd), "utf-8");
      } catch {
        emit(ctx, "Factory config unreadable. Run /setup-factory to recreate it.");
        return;
      }
      const head = headInstructions(ctx.cwd, config, args.trim());
      await pi.sendUserMessage(head);
    },
  });

  pi.registerCommand("setup-factory", {
    description: "Create a factory in this directory",
    handler: async (_args, ctx) => {
      if (factoryExists(ctx.cwd)) {
        emit(ctx, "Factory already exists here. Edit .pi/factory.json through the head agent.");
        return;
      }
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(ctx.cwd);
      } catch {
        entries = [];
      }
      const preview = entries.slice(0, 8).join(", ") || "(empty)";
      const create = ctx.hasUI
        ? await ctx.ui.confirm("Create factory here?", `Directory: ${ctx.cwd}\nContents: ${preview}`)
        : true;
      if (!create) return;
      let scopeDir = ctx.cwd;
      const subdirs = entries.filter((e) => {
        try {
          return fs.statSync(path.join(ctx.cwd, e)).isDirectory() && !e.startsWith(".");
        } catch {
          return false;
        }
      });
      if (subdirs.length > 1 && ctx.hasUI) {
        const picked = await ctx.ui.select("Where should agents run?", [".", ...subdirs]);
        if (picked === undefined) return;
        scopeDir = picked === "." ? ctx.cwd : path.join(ctx.cwd, picked);
      }
      fs.mkdirSync(path.join(ctx.cwd, ".pi"), { recursive: true });
      const config = { scopeDir, createdAt: new Date().toISOString(), agents: ["head", "builder", "verifier", "reviewer"] };
      fs.writeFileSync(configPath(ctx.cwd), `${JSON.stringify(config, null, 2)}\n`);
      emit(ctx, `Factory created. Scope: ${scopeDir}. Agents: head, builder, verifier, reviewer.`);
    },
  });
}
