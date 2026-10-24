import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type TaskStatus = "running" | "verifying" | "reviewing" | "merged" | "abandoned" | "paused";
type Approval = { role: "reviewer" | "verifier"; commit: string; ok: boolean };
type Blocker = { what: string; why: string; needed: string; next: string } | null;
type HumanFormat = "yes_no" | "choice" | "free_text";
type HumanRequest = {
  question: string;
  context: string;
  urgency: string;
  format: HumanFormat;
  options: string[];
  attempts: number;
};
const MAX_HUMAN_RETRIES = 3;
type Task = {
  status: TaskStatus;
  approvals: Approval[];
  blocker: Blocker;
  commit: string | null;
  needsVerification: boolean;
};
type Agent = { role: string; taskId: string | null };
type FactoryState = { scopeDir: string; tasks: Record<string, Task>; agents: Record<string, Agent>; human: Record<string, HumanRequest>; parked: Record<string, string> };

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
const PLAN_REL = ".pi/factory/plan";
const MODE_ENTRY = "factory-mode";
const DEFAULT_SUBAGENT = "delegate";
const DEACTIVATING = [/^stop factory$/i, /^factory off$/i, /^exit factory$/i, /^factory stop$/i];
const PLANNING_SHAPES = [/\bmigrat/i, /\brewrit/i, /\brearchitect/i, /\bredesign/i, /\boverhaul/i, /\bport(ing)?\b/i, /\bconvert\b/i, /\bfrom\b.+\bto\b/i, /\breplace\b.+\bwith\b/i, /\bswap\b/i];
const CORE_ROLES = ["builder", "verifier", "reviewer"];
const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".py", ".swift", ".go", ".rs", ".rb", ".java", ".kt", ".c", ".cpp", ".cs", ".vue", ".svelte"]);
const SCAN_SKIP = new Set([".git", ".pi", "node_modules", "dist", "build", "vendor", "Pods"]);

function needsPlanning(request: string): boolean {
  return PLANNING_SHAPES.some((r) => r.test(request));
}

function planExists(cwd: string): boolean {
  try {
    return fs.readdirSync(path.join(cwd, PLAN_REL)).some((f) => f.endsWith(".md"));
  } catch {
    return false;
  }
}

// Pi packages have no manifest key for agents, so a role's brief travels with the task instead of
// relying on a registered agent named after the role. Override with { "subagent": "worker" }.
function subagentName(cwd: string): string {
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath(cwd), "utf-8"));
    const name = typeof cfg?.subagent === "string" ? cfg.subagent.trim() : "";
    return name || DEFAULT_SUBAGENT;
  } catch {
    return DEFAULT_SUBAGENT;
  }
}

function roleBrief(role: string): string {
  const safe = role.toLowerCase().replace(/[^a-z0-9-]/g, "");
  if (!safe) return "";
  try {
    const raw = fs.readFileSync(new URL(`../agents/${safe}.md`, import.meta.url), "utf-8");
    return raw.replace(/^---[\s\S]*?---\s*/, "").trim();
  } catch {
    return "";
  }
}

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

type RepoFacts = {
  files: number;
  languages: { ext: string; files: number }[];
  docs: boolean;
  tests: boolean;
  ui: boolean;
};

type FlowProposal = {
  core: string[];
  optional: { role: string; why: string }[];
  alternatives: { name: string; roles: string[]; when: string }[];
};

function inspectRepo(cwd: string): RepoFacts {
  const counts = new Map<string, number>();
  let files = 0, docs = false, tests = false, ui = false;
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        docs ||= entry.name === "docs";
        tests ||= /^(tests?|__tests__)$/i.test(entry.name);
        ui ||= entry.name.endsWith(".xcodeproj");
        if (depth < 1 && !SCAN_SKIP.has(entry.name) && !entry.name.startsWith(".")) walk(path.join(dir, entry.name), depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      files += 1;
      const ext = path.extname(entry.name).toLowerCase();
      if (ext) counts.set(ext, (counts.get(ext) ?? 0) + 1);
      docs ||= /^readme(\.[a-z]+)?$/i.test(entry.name);
      tests ||= /[a-z]Tests?\.swift$/i.test(entry.name) || /\.(test|spec)\.[a-z]+$/i.test(entry.name) || /^(playwright|cypress|jest)\.config\.[a-z]+$/i.test(entry.name);
      ui ||= /\.(tsx|jsx|vue|svelte|html|css)$/i.test(entry.name);
    }
  };
  walk(cwd, 0);
  try {
    if (/"react-native"\s*:/.test(fs.readFileSync(path.join(cwd, "package.json"), "utf-8"))) ui = true;
  } catch {
    // a repo without package.json has no react-native marker
  }
  const languages = [...counts.entries()]
    .filter(([ext]) => CODE_EXTS.has(ext))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([ext, n]) => ({ ext, files: n }));
  return { files, languages, docs, tests, ui };
}

function proposeFlow(facts: RepoFacts): FlowProposal {
  const core = [...CORE_ROLES];
  const optional: { role: string; why: string }[] = [];
  optional.push({
    role: "planner",
    why:
      facts.files >= 200 || facts.languages.length >= 3
        ? `large repo: ${facts.files} files across ${facts.languages.length} languages`
        : "architecture-sized work needs a plan before builders run",
  });
  if (facts.docs) optional.push({ role: "docs-updater", why: "docs or README exists and will drift" });
  if (facts.ui) optional.push({ role: "evaluator", why: "UI surface exists, so variants need a judge" });
  const full = [...core, ...optional.map((o) => o.role)];
  return {
    core,
    optional,
    alternatives: [
      { name: "minimal", roles: core, when: "small, low-risk change" },
      { name: "full", roles: full, when: "consequential change across the detected surfaces" },
    ],
  };
}

function flowText(facts: RepoFacts, flow: FlowProposal): string {
  const langs = facts.languages.length ? facts.languages.map((l) => `${l.ext} ${l.files}`).join(", ") : "none detected";
  return [
    `Repo facts: ${facts.files} files. Languages: ${langs}.`,
    `Docs: ${facts.docs ? "yes" : "no"}. Tests: ${facts.tests ? "yes" : "no"}. UI: ${facts.ui ? "yes" : "no"}.`,
    `Core roles: ${flow.core.join(", ")}.`,
    flow.optional.length ? `Optional roles: ${flow.optional.map((o) => `${o.role} (${o.why})`).join("; ")}.` : "Optional roles: none for this repo.",
    `Alternatives: ${flow.alternatives.map((a) => `${a.name} = ${a.roles.join(", ")} (${a.when})`).join("; ")}.`,
  ].join("\n");
}

function agreedRoles(config: string): string[] {
  try {
    const roles = JSON.parse(config)?.flow?.roles;
    if (Array.isArray(roles) && roles.length && roles.every((r: unknown) => typeof r === "string")) return roles;
  } catch {
    // an unreadable config still gets the core roles
  }
  return [...CORE_ROLES];
}

const states = new Map<string, FactoryState>();

function planPendingPath(cwd: string): string {
  return path.join(cwd, PLAN_REL, ".required");
}

function planRequired(cwd: string): boolean {
  try {
    return fs.statSync(planPendingPath(cwd)).isFile();
  } catch {
    return false;
  }
}

function requirePlan(cwd: string): void {
  fs.mkdirSync(path.join(cwd, PLAN_REL), { recursive: true });
  fs.writeFileSync(planPendingPath(cwd), "architecture-sized request needs a plan before builders run\n");
}

function getState(scopeDir: string): FactoryState {
  let state = states.get(scopeDir);
  if (!state) {
    state = { scopeDir, tasks: {}, agents: {}, human: {}, parked: {} };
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

function checkHumanAnswer(req: HumanRequest, answer: string): string | null {
  const a = answer.trim();
  if (!a) return "Empty answer. Please reply with substance.";
  if (req.format === "yes_no" && !/^(yes|no|y|n)$/i.test(a)) return `Expected yes or no, got "${answer}".`;
  if (req.format === "choice" && !req.options.some((o) => o.toLowerCase() === a.toLowerCase()))
    return `Expected one of ${req.options.join(" | ")}, got "${answer}".`;
  return null;
}

function humanPrompt(req: HumanRequest): string {
  let hint = "Reply in free text.";
  if (req.format === "yes_no") hint = "Reply yes or no.";
  else if (req.format === "choice") hint = `Reply with one of: ${req.options.join(" | ")}.`;
  return `${req.question} [${req.urgency}] ${hint} Context: ${req.context}`;
}

const COMMIT_RE = /^[0-9a-f]{7,40}$/i;

function hasVerificationSkill(scopeDir: string): boolean {
  const skillsDir = path.join(scopeDir, ".pi", "skills");
  try {
    return fs
      .readdirSync(skillsDir, { withFileTypes: true })
      .some(
        (entry) =>
          entry.isDirectory() &&
          entry.name.startsWith("verify-") &&
          fs.existsSync(path.join(skillsDir, entry.name, "SKILL.md")),
      );
  } catch {
    return false;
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

function headSection(scopeDir: string, config: string, planning: boolean): string {
  return [
    `You are running inside factory mode for ${scopeDir}.`,
    `Factory config: ${config}`,
    `Agreed roles for this repo: ${agreedRoles(config).join(", ")}. Optional roles are opted in for consequential requests; the human can override per request.`,
    `Mechanics. Use the factory tools. launchAgent(taskId, role) spawns a Pi subagent with isolated context; builder and verifier are refused until a verify skill exists under <scope>/.pi/skills/verify-*/SKILL.md. sendMessage(from, to, body) passes the relevant point between agents, not full histories. setStatus(taskId, status) moves lifecycle; merged only comes from mergeTask. recordApproval(taskId, role, commit, ok) records a reviewer or verifier approval on an exact commit. canMerge(taskId) checks the merge gate. mergeTask(taskId) merges only when the gate passes. cleanupTask(taskId) releases resources. requestHuman(taskId, question, context, urgency, format) asks the human about true blockers and one-way doors only (format yes_no | choice | free_text, malformed answers retried up to 3 times). doneForNow(taskId, summary) parks a task with a done/next summary.`,
    `Code tasks run in isolation. Create a branch per task and a worktree with git worktree add. Open PRs and merge with gh without routine permission prompts.`,
    `Merge gate. Review approval is the minimum. Flows with verification require both reviewer and verifier approvals. Record each with recordApproval. Each approval must cover the exact commit merged. New commits invalidate stale approvals. Merge with mergeTask, which refuses while the gate fails. Never report success while required approvals are missing or failures stand.`,
    `Pause sets status paused and blocks merge, leaving work alone. Stop abandons the task and runs cleanup: release worktrees and agents, preserve work still needed, surface incomplete work. Never report completion falsely.`,
    `Clarify. If the human is unclear, ask one short question before assuming. Otherwise proceed and let them course-correct.`,
    hasVerificationSkill(scopeDir)
      ? `Verification skill present. Run it before any merge verdict.`
      : `Task zero. No verification skill exists yet. Generate one with the create-verification skill and prove it on one feature before doing anything else.`,
    planning
      ? `Planning required. This request is architecture-sized. Do not dispatch builders and do not substitute your own plan. Launch the planner role first with launchAgent and a bounded brief. The planner interviews the human, then writes a plan under ${PLAN_REL}/. Builders stay refused until that file exists.`
      : `Planning optional. Dispatch directly when the request is small. Route it to the planner with launchAgent when the shape is unclear.`,
  ].join("\n");
}

function toolText(outcome: any): string {
  const content = outcome?.result?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c) => c?.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n")
    .trim();
}

function textResult(text: string, details?: unknown) {
  return { content: [{ type: "text" as const, text }], details };
}

export default function factory(pi: ExtensionAPI): void {
  let modeOn = false;
  let lastCtx: any = null;

  const syncStatus = (ctx: any) => {
    if (ctx) lastCtx = ctx;
    const c = ctx || lastCtx;
    if (!c?.ui?.setStatus) return;
    try {
      const theme = c.ui.theme;
      if (!theme?.fg) return;
      c.ui.setStatus(
        "factory",
        modeOn
          ? `${theme.fg("accent", "●")} 🏭 ${theme.fg("muted", "factory: ")}${theme.fg("text", "ON")}`
          : undefined,
      );
    } catch {
      // theme proxies can throw before initTheme; the indicator is cosmetic
    }
  };

  const setMode = (on: boolean, ctx: any) => {
    modeOn = on;
    pi.appendEntry(MODE_ENTRY, { mode: on ? "on" : "off" });
    syncStatus(ctx);
    ctx?.ui?.notify?.(on ? "Factory mode on. Every message now runs through the head." : "Factory mode off.", "info");
  };

  const restoreMode = (ctx: any) => {
    const entries = ctx?.sessionManager?.getBranch?.() || ctx?.sessionManager?.getEntries?.() || [];
    modeOn = false;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (entry?.type !== "custom" || entry?.customType !== MODE_ENTRY) continue;
      modeOn = entry?.data?.mode === "on";
      break;
    }
    syncStatus(ctx);
  };

  pi.on("session_start", (_event: any, ctx: any) => {
    restoreMode(ctx);
  });

  pi.on("session_tree", (_event: any, ctx: any) => {
    restoreMode(ctx);
  });

  pi.on("input", (event: any, ctx: any) => {
    if (event?.source === "extension") return;
    const text = String(event?.text || "").trim();
    if (!text) return;
    if (modeOn && DEACTIVATING.some((r) => r.test(text))) {
      setMode(false, ctx);
      return;
    }
    if (!modeOn) return;
    const inputCwd = ctx?.cwd;
    if (inputCwd && needsPlanning(text) && !planExists(inputCwd)) requirePlan(inputCwd);
  });

  pi.on("before_agent_start", (event: any) => {
    const sections = event?.systemPromptOptions?.sections;
    if (!modeOn) {
      if (sections && typeof sections === "object") delete sections.factory;
      return;
    }
    const cwd = lastCtx?.cwd;
    if (!cwd || !factoryExists(cwd)) return;
    let config: string;
    try {
      config = fs.readFileSync(configPath(cwd), "utf-8");
    } catch {
      return;
    }
    const planning = planRequired(cwd) && !planExists(cwd);
    const section = headSection(cwd, config, planning);
    if (sections && typeof sections === "object") {
      sections.factory = section;
      return;
    }
    const base = event?.systemPrompt ? `${event.systemPrompt}\n\n` : "";
    return { systemPrompt: `${base}${section}` };
  });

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
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const state = getState(ctx.cwd);
      const task = getOrCreateTask(state, params.taskId);
      if (task.status === "paused" || task.status === "abandoned")
        return textResult(`Refused: task "${params.taskId}" is ${task.status}.`, { taskId: params.taskId });
      if ((params.role === "builder" || params.role === "verifier") && !hasVerificationSkill(state.scopeDir))
        return textResult(
          `Refused: no verification skill for ${state.scopeDir}. Generate one with the create-verification skill first. Expected ${path.join(state.scopeDir, ".pi", "skills")}/verify-*/SKILL.md.`,
          { taskId: params.taskId, role: params.role },
        );
      if (params.role === "builder" && planRequired(ctx.cwd) && !planExists(ctx.cwd))
        return textResult(
          `Refused: this request is architecture-sized and has no plan yet. Launch the planner first. Expected a plan under ${path.join(ctx.cwd, PLAN_REL)}/.`,
          { taskId: params.taskId, role: params.role },
        );
      try {
        const agentName = subagentName(ctx.cwd);
        const brief = roleBrief(params.role);
        const composed = brief ? `${brief}\n\n---\n\nAssignment: ${params.task}` : params.task;
        // Foreground: the head needs the verdict in hand, and background children are a host
        // capability that can be missing. A blocked launch reports the raw result instead of nothing.
        const outcome = await ctx.executeTool("subagent", { agent: agentName, task: composed, async: false });
        state.agents[`${params.taskId}:${params.role}`] = { role: params.role, taskId: params.taskId };
        const missing = brief ? "" : ` (no role brief found for ${params.role})`;
        if (outcome?.isError) {
          // The subagent tool is not callable from a nested tool in every host. Hand back the exact
          // launch so the head can issue it directly instead of silently losing the agent.
          return textResult(
            `Nested launch unavailable (${toolText(outcome) || "no message"}). Launch ${params.role}${missing} directly with the subagent tool: agent="${agentName}", async=false, and this exact task text:\n\n${composed}`,
            { taskId: params.taskId, role: params.role, directLaunch: { agent: agentName, task: composed } },
          );
        }
        const out = toolText(outcome) || "no text result";
        return textResult(`Launched ${params.role} via ${agentName}${missing} for "${params.taskId}": ${out}`, {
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
    async execute(_id: string, params: any) {
      return textResult(`Message from ${params.from} to ${params.to}: ${params.body}`);
    },
  });

  pi.registerTool({
    name: "setStatus",
    label: "Set task status",
    description:
      "Move a factory task through its lifecycle. Pause blocks merge and leaves work alone. Merged is refused; use mergeTask.",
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
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const state = getState(ctx.cwd);
      const task = requireTask(state, params.taskId);
      if (!task) return textResult(`Unknown task "${params.taskId}".`, { taskId: params.taskId });
      if (params.status === "merged")
        return textResult(
          `Refused: merged comes from mergeTask, not setStatus. Call mergeTask("${params.taskId}") after the gate passes.`,
          { taskId: params.taskId },
        );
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
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const gate = canMerge(params.taskId, getState(ctx.cwd));
      return textResult(gate.reason, { taskId: params.taskId, ok: gate.ok });
    },
  });

  pi.registerTool({
    name: "recordApproval",
    label: "Record approval",
    description:
      "Record a reviewer or verifier approval for a task on an exact commit. Replaces the prior approval from that role.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Factory task id" }),
      role: Type.Union([Type.Literal("reviewer"), Type.Literal("verifier")], {
        description: "Approving role",
      }),
      commit: Type.String({ minLength: 1, description: "Exact commit approved" }),
      ok: Type.Boolean({ description: "Whether the role approves" }),
    }),
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const state = getState(ctx.cwd);
      const task = requireTask(state, params.taskId);
      if (!task) return textResult(`Unknown task "${params.taskId}".`, { taskId: params.taskId });
      if (task.status === "paused" || task.status === "abandoned")
        return textResult(`Refused: task "${params.taskId}" is ${task.status}.`, { taskId: params.taskId });
      if (!COMMIT_RE.test(params.commit))
        return textResult(`Refused: "${params.commit}" is not a git commit (7 to 40 hex characters).`, {
          taskId: params.taskId,
        });
      task.approvals = task.approvals.filter((a) => a.role !== params.role);
      task.approvals.push({ role: params.role, commit: params.commit, ok: params.ok });
      return textResult(
        `Recorded ${params.role} approval for "${params.taskId}" at ${params.commit}: ok=${params.ok}.`,
        { taskId: params.taskId, role: params.role, commit: params.commit, ok: params.ok },
      );
    },
  });

  pi.registerTool({
    name: "mergeTask",
    label: "Merge task",
    description: "Merge a task through the merge gate. Refuses and changes nothing when the gate fails.",
    parameters: Type.Object({ taskId: Type.String({ minLength: 1, description: "Factory task id" }) }),
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const state = getState(ctx.cwd);
      const gate = canMerge(params.taskId, state);
      if (!gate.ok) return textResult(gate.reason, { taskId: params.taskId, ok: false });
      const task = state.tasks[params.taskId];
      task.status = "merged";
      appendTaskLog(ctx.cwd, params.taskId, "merged", task.commit);
      return textResult(gate.reason, { taskId: params.taskId, ok: true });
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
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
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
          notes.push(toolText(outcome) || "worktree removal attempted");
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

  pi.registerTool({
    name: "requestHuman",
    label: "Request human input",
    description:
      "Ask the human about a true blocker or one-way door. Reversible work proceeds without asking. Malformed answers retry up to 3 times, then escalate.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Factory task id" }),
      question: Type.String({ minLength: 1, description: "The exact question for the human" }),
      context: Type.String({ minLength: 1, description: "Why this is stuck and what follows once answered" }),
      urgency: Type.String({ minLength: 1, description: "How urgent the answer is" }),
      format: Type.Union([Type.Literal("yes_no"), Type.Literal("choice"), Type.Literal("free_text")], {
        description: "Expected answer shape",
      }),
      options: Type.Optional(Type.Array(Type.String(), { description: "Allowed answers when format is choice" })),
      answer: Type.Optional(Type.String({ description: "Human answer routed back to the task" })),
    }),
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const state = getState(ctx.cwd);
      const task = requireTask(state, params.taskId);
      if (!task) return textResult(`Unknown task "${params.taskId}".`, { taskId: params.taskId });
      if (task.status === "paused" || task.status === "abandoned")
        return textResult(`Refused: task "${params.taskId}" is ${task.status}.`, { taskId: params.taskId });
      if (params.format === "choice" && !(params.options ?? []).length)
        return textResult(`Refused: format "choice" needs options. Resend with options listed.`, {
          taskId: params.taskId,
        });
      if (params.answer === undefined) {
        const prior = state.human[params.taskId];
        const req: HumanRequest = {
          question: params.question,
          context: params.context,
          urgency: params.urgency,
          format: params.format,
          options: params.options ?? [],
          attempts: prior && prior.question === params.question ? prior.attempts : 0,
        };
        state.human[params.taskId] = req;
        task.blocker = {
          what: params.question,
          why: params.context,
          needed: params.question,
          next: `Unblocks when the human answers (${params.format}).`,
        };
        return textResult(`Human input requested for "${params.taskId}": ${humanPrompt(req)}`, {
          taskId: params.taskId,
          format: params.format,
        });
      }
      const req = state.human[params.taskId];
      if (!req)
        return textResult(`No pending human request for "${params.taskId}". Call without answer first.`, {
          taskId: params.taskId,
        });
      const err = checkHumanAnswer(req, params.answer);
      if (!err) {
        delete state.human[params.taskId];
        task.blocker = null;
        return textResult(`Human answered for "${params.taskId}": ${params.answer.trim()}`, {
          taskId: params.taskId,
        });
      }
      req.attempts += 1;
      if (req.attempts >= MAX_HUMAN_RETRIES) {
        task.blocker = {
          what: req.question,
          why: req.context,
          needed: req.question,
          next: `Human answers were malformed ${req.attempts} times. Escalated: decide without them or pause the task.`,
        };
        return textResult(
          `Escalated "${params.taskId}" after ${req.attempts} malformed answers. Last error: ${err} Blocker: stuck on "${req.question}" because "${req.context}". Needed: "${req.question}". Next once it arrives: resume the task.`,
          { taskId: params.taskId, escalated: true },
        );
      }
      return textResult(
        `Malformed answer for "${params.taskId}" (attempt ${req.attempts} of ${MAX_HUMAN_RETRIES}). ${err}`,
        { taskId: params.taskId },
      );
    },
  });

  pi.registerTool({
    name: "doneForNow",
    label: "Park task for now",
    description: "Park a task with a summary of what is done and what is next. Resume with setStatus running.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Factory task id" }),
      summary: Type.String({ minLength: 1, description: "What is done and what is next" }),
    }),
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const state = getState(ctx.cwd);
      const task = requireTask(state, params.taskId);
      if (!task) return textResult(`Unknown task "${params.taskId}".`, { taskId: params.taskId });
      task.status = "paused";
      state.parked[params.taskId] = params.summary;
      const n = appendTaskLog(ctx.cwd, params.taskId, "paused", task.commit);
      return textResult(
        `Task "${params.taskId}" parked at event-${n}. Summary: ${params.summary} Resume: setStatus running, then continue at the next step.`,
        { taskId: params.taskId, status: "paused" },
      );
    },
  });

  pi.registerCommand("factory", {
    description: "Toggle factory mode (on | off | status). Every message then runs through the head.",
    handler: async (args, ctx) => {
      const cmd = args.trim().toLowerCase();
      if (cmd === "status") {
        emit(ctx, `Factory mode ${modeOn ? "on" : "off"} for ${ctx.cwd}.`);
        return;
      }
      if (!factoryExists(ctx.cwd)) {
        emit(ctx, NO_FACTORY);
        return;
      }
      if (cmd === "off" || cmd === "stop") {
        setMode(false, ctx);
        return;
      }
      const wasOn = modeOn;
      setMode(true, ctx);
      if (cmd && cmd !== "on") {
        emit(ctx, `Factory mode on. Send that as a normal message, not as a command argument.`);
        return;
      }
      if (!wasOn) emit(ctx, `Factory head active for ${ctx.cwd}. Send your request as a normal message.`);
    },
  });

  pi.registerCommand("setup-factory", {
    description: "Create a factory in this directory",
    handler: async (_args, ctx) => {
      if (factoryExists(ctx.cwd)) {
        emit(ctx, "Factory already exists here. Edit .pi/factory.json through the head agent.");
        return;
      }
      const facts = inspectRepo(ctx.cwd);
      const proposal = proposeFlow(facts);
      emit(ctx, flowText(facts, proposal));

      let roles = [...proposal.core, ...proposal.optional.map((o) => o.role)];
      if (ctx.hasUI) {
        const yes = await ctx.ui.confirm(
          "Use this flow?",
          `Core: ${proposal.core.join(", ")}\nOptional: ${proposal.optional.map((o) => o.role).join(", ") || "none"}`,
        );
        if (!yes) {
          const picked = await ctx.ui.select(
            "Which flow instead?",
            proposal.alternatives.map((a) => `${a.name}: ${a.roles.join(", ")} (${a.when})`),
          );
          const name = String(picked ?? "").split(":")[0];
          roles = [...(proposal.alternatives.find((a) => a.name === name)?.roles ?? proposal.core)];
        }
      } else {
        emit(ctx, "No UI here, taking the full proposal.");
      }

      const scopeDir = ctx.cwd;
      fs.mkdirSync(path.join(ctx.cwd, ".pi"), { recursive: true });
      const optional = roles.filter((role) => !proposal.core.includes(role));
      const config = {
        scopeDir,
        createdAt: new Date().toISOString(),
        agents: ["head", ...roles],
        flow: { roles, optional, agreedAt: new Date().toISOString() },
      };
      fs.writeFileSync(configPath(ctx.cwd), `${JSON.stringify(config, null, 2)}\n`);
      emit(ctx, `Factory created. Scope: ${scopeDir}. Flow: ${roles.join(", ")}.`);
      const skillsDir = path.join(scopeDir, ".pi", "skills");
      const brief = [
        `Task zero for the new factory at ${scopeDir}.`,
        `Generate the project verification skill before anything else. Follow the create-verification skill exactly and interview the repo, not the user:`,
        `write ${skillsDir}/verify-<app>/SKILL.md with Launch, Doctor, Drive, Evidence, and Cleanup, plus features/ for the top 3 to 5 features.`,
        `Then run those instructions once on one feature end to end and confirm the evidence still exists after cleanup. Never-executed counts as draft.`,
        `Prefer a harness the repo already has: Playwright, Cypress, a PTY helper, or curl. Do not add a verification framework.`,
        `Report the skill path and the proof you ran. Builders stay refused until ${skillsDir}/verify-*/SKILL.md exists.`,
      ].join(" ");
      setMode(true, ctx);
      if (ctx.hasUI) {
        await pi.sendUserMessage(brief);
      } else {
        emit(
          ctx,
          `Task zero pending: send any message and the head generates the verification skill before anything else. Builders stay refused until ${skillsDir}/verify-*/SKILL.md exists.`,
        );
      }
    },
  });
}
