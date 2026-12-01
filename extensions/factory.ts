import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  DurableUnavailableError,
  closeStores,
  eventTail,
  readLedger,
  readTask,
  resolveScopeDir,
  runInScope,
  storePath,
  updateTask,
  type LedgerCheck as CheckRun,
  type LedgerReview as ReviewVerdict,
  type LedgerSnapshot,
  type LedgerTask as Task,
  type ReviewAxis,
} from "./durable/index.ts";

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
type HooksOutcome = { status: "unchanged" | "installed" | "skipped"; reason: string };
type GitignoreOutcome = { status: "added" | "present" | "skipped"; reason: string };
type ScopeCount = { scope: string; count: number };
type RangeWiring = { command: string; action: "appended" | "replaced" | "unchanged" | "left"; note: string };

function safeQuote(s: string): string {
  return s.replace(/'/g, `'\\''`);
}

function isWorktreePathSafe(worktree: string): boolean {
  if (!worktree || !worktree.trim()) return false;
  if (/[\n\r]/.test(worktree)) return false;
  return true;
}

const NO_FACTORY = "No factory found in this directory.\nRun /setup-factory to create one.";
const CONFIG_REL = ".pi/factory.json";
const PLAN_REL = ".pi/factory/plan";
const TASK_ZERO_REL = ".pi/factory/task-zero.md";
const MODE_ENTRY = "factory-mode";
const SUBAGENT_INSTALL_CMD = "pi install npm:pi-subagents";

// Detect whether the host Pi session has the `subagent` tool registered (from pi-subagents).
// Returns true when present, false when confirmed absent, and null when the host does not expose
// getAllTools/getActiveTools (for example minimal unit-test harnesses).
function detectSubagentTool(pi: any): boolean | null {
  try {
    if (typeof pi?.getAllTools === "function") {
      const all = pi.getAllTools();
      if (Array.isArray(all)) return all.some((t: any) => t?.name === "subagent");
    }
    if (typeof pi?.getActiveTools === "function") {
      const active = pi.getActiveTools();
      if (Array.isArray(active)) return active.includes("subagent");
    }
  } catch {
    return null;
  }
  return null;
}

function subagentMissingMessage(): string {
  return `Missing prerequisite: the "subagent" tool is not installed in this Pi session (comes from pi-subagents). Install it with:\n  ${SUBAGENT_INSTALL_CMD}\nthen restart Pi and re-run.`;
}

const PROTOCOL_SKILL_REL = "skills/commit-protocol/SKILL.md";
const REVIEW_SUMMARY_LIMIT = 2000;
// Per-section caps applied BEFORE joining, so a long STANDARDS body can never push the SPEC
// heading past the stored summary limit.
const REVIEW_AXIS_FINDINGS_LIMIT = 800;
const REVIEW_SUMMARY_EXTRA_LIMIT = 400;

function standardCommitSkillPath(): string | null {
  const fromEnv = process.env.FACTORY_STANDARD_COMMIT_SKILL?.trim();
  if (fromEnv) return fs.existsSync(fromEnv) ? fromEnv : null;
  const candidate = path.join(os.homedir(), ".agents", "skills", "standard-commit", "SKILL.md");
  return fs.existsSync(candidate) ? candidate : null;
}
function commitProtocolPath(): string {
  return fileURLToPath(new URL(`../${PROTOCOL_SKILL_REL}`, import.meta.url));
}
const DEACTIVATING = [/^stop factory$/i, /^factory off$/i, /^exit factory$/i, /^factory stop$/i];
const CORE_ROLES = ["builder", "reviewer"];
const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".py", ".swift", ".go", ".rs", ".rb", ".java", ".kt", ".c", ".cpp", ".cs", ".vue", ".svelte"]);
const SCAN_SKIP = new Set([".git", ".pi", "node_modules", "dist", "build", "vendor", "Pods"]);

// One plan file per task: a repo-wide *.md match would let one plan satisfy every task forever.
function planPath(cwd: string, taskId: string): string {
  return path.join(cwd, PLAN_REL, `${safeTaskId(taskId)}.md`);
}

function planExists(cwd: string, taskId: string): boolean {
  try {
    return fs.statSync(planPath(cwd, taskId)).isFile();
  } catch {
    return false;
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

/**
 * Current Pi session identity from ctx.sessionManager, used to enforce cold-review separation:
 * the session that records a cold review verdict must be a distinct context from the author
 * session that built or recorded the candidate commit.
 */
function currentSessionId(ctx: any): string | null {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (typeof id === "string" && id.trim()) return id.trim();
  } catch {
    // ignore unreadable session manager
  }
  try {
    const headerId = ctx?.sessionManager?.getHeader?.()?.id;
    if (typeof headerId === "string" && headerId.trim()) return headerId.trim();
  } catch {
    // ignore unreadable session header
  }
  if (typeof ctx?.sessionId === "string" && ctx.sessionId.trim()) return ctx.sessionId.trim();
  return null;
}

/**
 * Author session identity from git commit metadata (optional trailer `Factory-Author-Session: <id>`)
 * when a worker committed from a separate Pi session and included the trailer, or null if absent.
 */
async function commitAuthorSession(ctx: any, commit: string | null, task?: Task | null): Promise<string | null> {
  if (!commit || !ctx?.executeTool) return null;
  const dir = safeQuote(commitResolveDir(ctx, task));
  const sha = safeQuote(commit);
  const command = `git -C '${dir}' show -s --format=%B '${sha}' 2>/dev/null`;
  try {
    const outcome = await ctx.executeTool("bash", { command });
    if (outcome?.isError) return null;
    const text = toolText(outcome);
    const match = /^Factory-Author-Session:\s*(\S+)\s*$/im.exec(text);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

function emit(ctx: any, text: string): void {
  if (ctx?.hasUI) ctx.ui.notify(text, "info");
  console.log(text);
}

function failCommand(ctx: any, message: string): void {
  if (ctx?.hasUI) ctx.ui.notify(message, "error");
  console.error(message);
  if (!ctx?.hasUI) process.exitCode = 1;
}

function configPath(cwd: string): string {
  return path.join(cwd, CONFIG_REL);
}

// Repo-local config only: used for settings that must describe this repo (core.hooksPath),
// never for the identity a commit will carry.
function gitConfigValue(cwd: string, key: string): string {
  try {
    return execFileSync("git", ["-C", cwd, "config", "--local", key], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    return "";
  }
}

// Effective config (local, falling back to global/system) is exactly what a commit in this
// repo would carry and what scripts/commit-guard.mjs reads. Outside a git work tree `git
// config` would still surface the host's global identity, so a non-git directory reads nothing.
function gitEffectiveConfigValue(cwd: string, key: string): string {
  if (!isGitRepo(cwd)) return "";
  try {
    return execFileSync("git", ["-C", cwd, "config", key], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    return "";
  }
}

// The recorded identity is read from the repo's effective git config once at setup time; the
// commit guard later compares git config and every commit against that one recorded value.
function recordedIdentity(cwd: string): { name: string; email: string } | null {
  const name = gitEffectiveConfigValue(cwd, "user.name");
  const email = gitEffectiveConfigValue(cwd, "user.email");
  return name && email ? { name, email } : null;
}

// Mode is a property of the directory, not of one session: every print-mode run is a new session,
// and a factory that silently turns itself off between messages is not a mode at all.
function persistedMode(cwd: string): boolean | null {
  try {
    const mode = JSON.parse(fs.readFileSync(configPath(cwd), "utf-8"))?.mode;
    return mode === "on" ? true : mode === "off" ? false : null;
  } catch {
    return null;
  }
}

function persistMode(cwd: string, on: boolean): void {
  try {
    const p = configPath(cwd);
    const config = JSON.parse(fs.readFileSync(p, "utf-8"));
    config.mode = on ? "on" : "off";
    fs.writeFileSync(p, `${JSON.stringify(config, null, 2)}\n`);
  } catch {
    // no factory here, or an unreadable config: the session entry still carries the mode
  }
}

function factoryExists(cwd: string): boolean {
  try {
    return fs.statSync(configPath(cwd)).isFile();
  } catch {
    return false;
  }
}

type CheckCommandResult = { ok: true; command: string | null } | { ok: false; error: string };

function readCheckCommand(scopeDir: string): CheckCommandResult {
  const file = configPath(scopeDir);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch (error: any) {
    if (error?.code === "ENOENT") return { ok: true, command: null };
    return {
      ok: false,
      error: `unreadable factory config at ${file}: ${error?.message ?? "read failed"}`,
    };
  }
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch (error: any) {
    return {
      ok: false,
      error: `unreadable factory config at ${file}: ${error?.message ?? "invalid JSON"}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      error: `unreadable factory config at ${file}: expected a JSON object`,
    };
  }
  const command = parsed?.check?.command;
  return { ok: true, command: typeof command === "string" && command.trim() ? command.trim() : null };
}

// One rule, three readers: the gate, the approval and the task listing must agree about it.
// Returns why the check is not satisfied, or null when the scope has no check to satisfy.
function checkRequirement(
  task: Task,
  scopeDir: string,
  commit: string | null,
  checkCommit: string | null = task.check?.commit ?? null,
): string | null {
  const check = readCheckCommand(scopeDir);
  if (!check.ok) return `${check.error}; fix or repair ${configPath(scopeDir)}`;
  if (!check.command) return null;
  const run = task.check;
  if (run && run.ok === true && checkCommit === commit && commit) return null;
  return `no passing check at ${commit ?? "no commit"}`;
}

// --- Setup helpers: hooks, commit scopes, and range-check wiring for create and update. ---
// The commit-scope grammar is the same [a-z-]+ the guard's subject rule enforces; a scope not
// observed in real commit subjects is never recorded.
const SCOPE_RE = /^[a-z-]+$/;
const SUBJECT_SCOPE_RE = /^[a-z]+(?:\(([a-z-]+)\))?(!)?: /;
const DEFAULT_SCOPE_LIST = "factory, docs, agents, skills";

// The running package owns the scripts: hooks, the installer, and the range-check script all
// resolve from the extension file's own location, so a moved checkout keeps one coherent set.
function packageScriptsDir(): string {
  return fileURLToPath(new URL("../scripts", import.meta.url));
}
function factoryHooksDir(): string {
  return path.join(packageScriptsDir(), "hooks");
}
function installHooksScript(): string {
  return path.join(packageScriptsDir(), "install-hooks.sh");
}
function checkCommitsScript(): string {
  return path.join(packageScriptsDir(), "check-commits.sh");
}
function rangeWiringLine(): string {
  return `bash '${safeQuote(checkCommitsScript())}' "$(git rev-parse --show-toplevel)"`;
}

function isGitRepo(cwd: string): boolean {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim() === "true";
  } catch {
    return false;
  }
}

function commitSubjects(cwd: string, limit: number): string[] {
  try {
    return execFileSync("git", ["-C", cwd, "log", "-n", String(limit), "--format=%s"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
      .split(/\r?\n/)
      .filter((l) => l.trim());
  } catch {
    return []; // not a git repo, or no history: nothing was observed, nothing is recorded
  }
}

/** @param {unknown} raw @returns {string[] | null} */
function validScopes(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  if (!raw.every((s) => typeof s === "string" && SCOPE_RE.test(s))) return null;
  return raw as string[];
}

/**
 * Scopes observed in recent commit subjects (git log --format=%s), conventional subjects only,
 * sorted by frequency then name. The same [a-z-]+ grammar as the guard.
 * @param {string} cwd @returns {ScopeCount[]}
 */
function observedScopes(cwd: string, limit = 200): ScopeCount[] {
  const counts = new Map<string, number>();
  for (const subject of commitSubjects(cwd, limit)) {
    const m = SUBJECT_SCOPE_RE.exec(subject.trim());
    if (!m || !m[1]) continue;
    counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([scope, count]) => ({ scope, count }))
    .sort((a, b) => b.count - a.count || a.scope.localeCompare(b.scope));
}

/**
 * Point core.hooksPath at the running package's tracked hooks dir via the tracked installer
 * (execFileSync with an argument array, no shell string). Reports unchanged when already
 * equal, installed when changed, skipped with a reason when this is not a git repo.
 * @param {string} cwd @returns {HooksOutcome}
 */
function wireHooks(cwd: string): HooksOutcome {
  if (!isGitRepo(cwd)) return { status: "skipped", reason: "not a git repo" };
  const target = factoryHooksDir();
  if (gitConfigValue(cwd, "core.hooksPath") === target) return { status: "unchanged", reason: target };
  try {
    execFileSync(installHooksScript(), [cwd], { stdio: ["ignore", "pipe", "pipe"] });
  } catch (e: any) {
    return { status: "skipped", reason: `hook install failed: ${e?.message ?? "unknown error"}` };
  }
  return { status: "installed", reason: target };
}

/**
 * A file inside a nested repo (e.g. the workspace gitlink gate's package checkout) is owned by
 * that nested repo, so a setup run in the enclosing repo must never edit it.
 * @param {string} filePath @param {string} toplevel @returns {boolean}
 */
function isInsideNestedRepo(filePath: string, toplevel: string): boolean {
  const top = path.resolve(toplevel);
  let dir = path.dirname(path.resolve(filePath));
  for (let depth = 0; depth < 10; depth += 1) {
    if (dir === top) return false;
    if (!dir.startsWith(top + path.sep)) return false;
    try {
      const own = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      if (own && own !== top) return true;
    } catch {
      // git cannot reach this directory; keep walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

/**
 * Wire the one-line pre-merge range check into a check.command that is a bash|sh <script> call
 * whose script is a regular file owned by this repo's own toplevel (never a nested repo's file).
 * The command string is never rewritten except appending the line, replacing a differing
 * check-commits.sh line (stale package path repair), or leaving everything alone.
 * @param {string} cwd @param {string} command @returns {RangeWiring}
 */
function wireRangeCheck(cwd: string, command: string): RangeWiring {
  const line = rangeWiringLine();
  const lines = command.split(/\r?\n/);
  const existing = lines.findIndex((l) => l.includes("check-commits.sh"));
  if (existing >= 0) {
    if (lines[existing] === line) return { command, action: "unchanged", note: line };
    lines[existing] = line;
    return { command: lines.join("\n"), action: "replaced", note: line };
  }
  const m = lines[0].match(/^(?:bash|sh)\s+(?:'([^']+)'|"([^"]+)"|(\S+))$/);
  if (!m) return { command, action: "left", note: line };
  const script = m[1] ?? m[2] ?? m[3];
  const resolved = path.resolve(cwd, script);
  let toplevel = "";
  try {
    toplevel = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    toplevel = "";
  }
  const insideToplevel = toplevel !== "" && (resolved === toplevel || resolved.startsWith(toplevel + path.sep));
  let regular = false;
  try {
    regular = fs.statSync(resolved).isFile();
  } catch {
    regular = false;
  }
  if (!insideToplevel || !regular || isInsideNestedRepo(resolved, toplevel))
    return { command, action: "left", note: line };
  lines.push(line);
  return { command: lines.join("\n"), action: "appended", note: line };
}

/**
 * Derive a valid starter scope name from package.json's unscoped name or the repo directory name.
 * Always conforms to SCOPE_RE ([a-z-]+), falling back to "app".
 * @param {string} cwd @returns {string}
 */
function deriveRepoScope(cwd: string): string {
  let raw = "";
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
    if (typeof pkg?.name === "string" && pkg.name.trim()) {
      raw = pkg.name.trim().replace(/^@[^/]+\//, "");
    }
  } catch {
    // no readable package.json
  }
  if (!raw) raw = path.basename(path.resolve(cwd));
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return slug && SCOPE_RE.test(slug) ? slug : "app";
}

/**
 * Parse a comma- or whitespace-separated scope input string into deduplicated valid scopes.
 * @param {string} raw @returns {string[] | null}
 */
function parseScopeInput(raw: string): string[] | null {
  const parts = raw
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const unique = [...new Set(parts)];
  return validScopes(unique);
}

/**
 * Propose commit scopes for a repo:
 * - When recent commits already use conventional scopes, offer that observed set.
 * - When no scopes are observed (a brand-new or non-conventional repo), bootstrap a starter set
 *   derived from package.json name or directory name (plus `docs` and `chore`, or custom input
 *   when UI is present) so the app repo owns its scopes instead of inheriting the factory's own
 *   default set.
 * @param {any} ctx @param {string} cwd @returns {Promise<{ scopes: string[] | null, counts: string, source: "observed" | "bootstrapped" | "declined" }>}
 */
async function proposeCommitScopes(
  ctx: any,
  cwd: string,
): Promise<{ scopes: string[] | null; counts: string; source: "observed" | "bootstrapped" | "declined" }> {
  const observed = observedScopes(cwd);
  if (observed.length) {
    const proposal = observed.map((o) => o.scope);
    const counts = observed.map((o) => `${o.scope} ${o.count}`).join(", ");
    let accept = !ctx.hasUI;
    if (ctx.hasUI) {
      const yes = await ctx.ui.confirm(
        "Record the commit scopes observed in recent commit subjects?",
        `Observed: ${counts}. Recording publishes these as this workspace's scope set; unobserved scopes stay rejected.`,
      );
      accept = yes === true;
    }
    return accept ? { scopes: proposal, counts, source: "observed" } : { scopes: null, counts, source: "declined" };
  }
  const primary = deriveRepoScope(cwd);
  const starter = [...new Set([primary, "docs", "chore"])];
  if (ctx.hasUI) {
    if (typeof ctx.ui?.input === "function") {
      const entered = await ctx.ui.input(
        "Commit scopes for this repo (comma-separated, [a-z-]+):",
        starter.join(", "),
      );
      const parsed = typeof entered === "string" ? parseScopeInput(entered) : null;
      if (parsed) return { scopes: parsed, counts: "", source: "bootstrapped" };
    } else {
      const yes = await ctx.ui.confirm(
        `Record starter commit scopes (${starter.join(", ")}) for this repo?`,
        "No conventional commit scopes were found in recent history. Recording a project scope set keeps commits out of the factory's own default scopes. You can edit commitScopes in .pi/factory.json anytime.",
      );
      if (yes === false) return { scopes: null, counts: "", source: "declined" };
    }
  }
  return { scopes: starter, counts: "", source: "bootstrapped" };
}

type RepoFacts = {
  files: number;
  languages: { ext: string; files: number }[];
  docs: boolean;
  tests: boolean;
  ui: boolean;
  check: string | null;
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
  let packageTest = false;
  try {
    const script = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf-8"))?.scripts?.test;
    packageTest = typeof script === "string" && script.trim() !== "";
  } catch {
    // a repo without a readable package.json has no npm test
  }
  const check = fs.existsSync(path.join(cwd, "scripts", "prove.sh"))
    ? "bash scripts/prove.sh"
    : packageTest
      ? "npm test"
      : null;
  const languages = [...counts.entries()]
    .filter(([ext]) => CODE_EXTS.has(ext))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([ext, n]) => ({ ext, files: n }));
  return { files, languages, docs, tests, ui, check };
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

// Human requests are session-scoped conversation, not task state: they are re-derived by asking
// again, so they stay in memory and never touch the ledger.
const humanRequests = new Map<string, Record<string, HumanRequest>>();

function humanState(scopeDir: string): Record<string, HumanRequest> {
  const key = resolveScopeDir(scopeDir);
  let human = humanRequests.get(key);
  if (!human) {
    human = {};
    humanRequests.set(key, human);
  }
  return human;
}

// A missing or unopenable store fails closed: the tool reports the install line and writes
// nothing. Every factory tool is registered through `durableTool`, so no tool can fall back to
// JSON state and no tool body repeats the catch.
function storeFailure(error: unknown): string | null {
  return error instanceof DurableUnavailableError ? error.message : null;
}

function durableTool<T extends { execute: (...args: any[]) => Promise<any> }>(definition: T): T {
  const execute = definition.execute.bind(definition);
  return {
    ...definition,
    async execute(...args: any[]) {
      const ctx = args[4];
      const run = async () => {
        try {
          return await execute(...args);
        } catch (error) {
          const message = storeFailure(error);
          if (message === null) throw error;
          return textResult(message, { durable: false });
        }
      };
      return typeof ctx?.cwd === "string" && ctx.cwd ? runInScope(ctx.cwd, run) : run();
    },
  } as T;
}

// Pause/resume log lines live in the ledger now. LogLine: "- <time> | <event> | <commit>".
// Git branch and worktree stay the source of truth; the event list is only a bookmark.
// A lane path and branch come from the task id alone. A sanitized id that lost or truncated
// characters would let two different tasks share one tree, so it carries an FNV-1a digest of the
// ORIGINAL id: the same id yields the same suffix in every process, and a clean id never moves.
function taskIdDigest(taskId: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < taskId.length; i += 1) {
    hash = Math.imul(hash ^ taskId.charCodeAt(i), 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function safeTaskId(taskId: string): string {
  const safe = taskId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "task";
  return safe === taskId ? safe : `${safe}-${taskIdDigest(taskId)}`;
}

// One lane per task, owned by the factory: the path and branch derive from the task id alone,
// so the head never invents a location and two tasks can never share a tree.
function lanePathFor(scopeDir: string, taskId: string): string {
  return path.join(scopeDir, ".pi", "factory", "worktrees", safeTaskId(taskId));
}

function laneBranchFor(taskId: string): string {
  return `factory/${safeTaskId(taskId)}`;
}

/** What the lane directory is right now: the task's live worktree, something else, or absent. */
type LaneProbe =
  | { kind: "live"; branch: string; head: string; defaultBase: string | null }
  | { kind: "dead"; detail: string; defaultBase: string | null }
  | { kind: "missing"; branchTip: string | null; checkedOutAt: string | null; defaultBase: string | null }
  | { kind: "unreadable"; detail: string };

function shortSha(sha: string | null): string {
  return sha ? sha.slice(0, 7) : "unknown";
}

function describeLaneProbe(probe: LaneProbe, expectedBranch: string): string {
  if (probe.kind === "live") return `it is on branch ${probe.branch}, expected ${expectedBranch}`;
  if (probe.kind === "missing") return "the path exists but the branch is not checked out";
  return probe.detail;
}

function hasBashTool(ctx: any): boolean {
  return Array.isArray(ctx?.tools) && ctx.tools.some((tool: any) => tool?.name === "bash");
}

// The diagnosis is read-only and answers one verdict line plus key/value detail. It compares the
// lane's git common dir against this repo's, so a worktree of another repository is named as
// such instead of being treated as this task's lane.
function laneProbeScript(dir: string, lane: string, branch: string, explicitBase?: string): string {
  return [
    `DIR='${dir}'`,
    `LANE='${lane}'`,
    `BR='${branch}'`,
    baseResolveScript(dir, explicitBase),
    `printf 'DEFAULTBASE:%s\\n' "$BASE"`,
    `if [ -e "$LANE" ]; then`,
    `  if [ ! -d "$LANE" ]; then printf 'LANE:dead:path exists and is not a directory\\n'; exit 0; fi`,
    `  LB=$(git -C "$LANE" rev-parse --abbrev-ref HEAD 2>/dev/null)`,
    `  LH=$(git -C "$LANE" rev-parse HEAD 2>/dev/null)`,
    `  LC=$(git -C "$LANE" rev-parse --git-common-dir 2>/dev/null)`,
    `  DC=$(git -C "$DIR" rev-parse --git-common-dir 2>/dev/null)`,
    `  if [ -z "$LB" ] || [ -z "$LH" ]; then printf 'LANE:dead:path exists but is not a git worktree\\n'; exit 0; fi`,
    `  case "$LC" in /*) LCP="$LC";; *) LCP="$LANE/$LC";; esac`,
    `  case "$DC" in /*) DCP="$DC";; *) DCP="$DIR/$DC";; esac`,
    `  LCN=$(cd "$LCP" 2>/dev/null && pwd -P)`,
    `  DCN=$(cd "$DCP" 2>/dev/null && pwd -P)`,
    `  if [ -z "$LCN" ] || [ "$LCN" != "$DCN" ]; then printf 'LANE:dead:path is a git worktree of a different repository\\n'; exit 0; fi`,
    `  if [ "$LB" != "$BR" ]; then printf 'LANE:dead:worktree is on branch %s, expected %s\\n' "$LB" "$BR"; exit 0; fi`,
    `  printf 'LANE:live\\nBRANCH:%s\\nHEAD:%s\\n' "$LB" "$LH"`,
    `  exit 0`,
    `fi`,
    `BT=$(git -C "$DIR" rev-parse --verify --quiet "refs/heads/$BR" 2>/dev/null)`,
    `SLOT=$(git -C "$DIR" worktree list --porcelain 2>/dev/null | awk -v br="refs/heads/$BR" '/^worktree /{p=substr($0,10)} $0=="branch "br {print p}' | head -1)`,
    `printf 'LANE:missing\\nTIP:%s\\nSLOT:%s\\n' "$BT" "$SLOT"`,
  ].join("\n");
}

function parseLaneProbe(text: string): LaneProbe {
  const lines = text.split("\n").map((line) => line.trim());
  const fields = new Map<string, string>();
  for (const line of lines) {
    const at = line.indexOf(":");
    if (at > 0 && !line.startsWith("LANE:")) fields.set(line.slice(0, at), line.slice(at + 1));
  }
  const defaultBase = fields.get("DEFAULTBASE") || null;
  const marker = lines.find((line) => line.startsWith("LANE:"));
  if (!marker) return { kind: "unreadable", detail: text.slice(-300) || "(no output)" };
  const value = marker.slice("LANE:".length);
  const kind = value.split(":")[0];
  const detail = value.slice(kind.length + (value.length > kind.length ? 1 : 0));
  if (kind === "live") {
    const branch = fields.get("BRANCH") ?? "";
    const head = fields.get("HEAD") ?? "";
    if (!branch || !head) return { kind: "unreadable", detail: `live lane without a branch or head: ${text.slice(-300)}` };
    return { kind: "live", branch, head, defaultBase };
  }
  if (kind === "dead") return { kind: "dead", detail: detail || "the path is not this task's worktree", defaultBase };
  if (kind === "missing")
    return { kind: "missing", branchTip: fields.get("TIP") || null, checkedOutAt: fields.get("SLOT") || null, defaultBase };
  return { kind: "unreadable", detail: text.slice(-300) || `unknown lane verdict "${kind}"` };
}

async function probeLane(ctx: any, lane: string, branch: string, explicitBase?: string): Promise<LaneProbe> {
  if (!hasBashTool(ctx)) return { kind: "unreadable", detail: "no bash tool in this session" };
  try {
    const outcome = await ctx.executeTool("bash", {
      command: laneProbeScript(safeQuote(ctx.cwd), safeQuote(lane), safeQuote(branch), explicitBase),
    });
    if (outcome?.isError)
      return { kind: "unreadable", detail: toolText(outcome) || "bash is unavailable in this session" };
    return parseLaneProbe(toolText(outcome));
  } catch (error: any) {
    return { kind: "unreadable", detail: error?.message ?? "bash failed" };
  }
}

/** The add script's markers: exit code and ref, plus the base commit and the lane tip it saw. */
type LaneAdd = {
  code: string;
  ref: string;
  baseCommit: string | null;
  tip: string | null;
  /** The branch ref after the attempt: `-B` writes it before the path check, so a failure can leave one. */
  branchTip: string | null;
  /** True only when this call pruned the stale registration and it is verifiably gone. */
  pruned: boolean;
  /** Why the prune did not clear the registration, when one was attempted and it survived. */
  pruneFailure: string | null;
  output: string;
};

function parseLaneAdd(text: string): LaneAdd | null {
  const lines = text.split("\n");
  const marker = lines.map((line) => line.trim()).find((line) => line.startsWith("WT:"));
  if (!marker) return null;
  const parsed = /^WT:(-?\d+|exists|no-base):(.*)$/.exec(marker);
  if (!parsed) return null;
  const field = (name: string): string | null => {
    const line = lines.find((entry) => entry.trim().startsWith(`${name}:`));
    const value = line ? line.trim().slice(name.length + 1) : "";
    return value || null;
  };
  const output = lines
    .map((line) => line.trim())
    .filter(
      (line) =>
        line &&
        !line.startsWith("WT:") &&
        !line.startsWith("WTBASE:") &&
        !line.startsWith("WTTIP:") &&
        !line.startsWith("WTBR:") &&
        !line.startsWith("WTPRUNED:") &&
        !line.startsWith("WTPRUNEFAIL:"),
    )
    .slice(-3)
    .join("\n");
  return {
    code: parsed[1],
    ref: parsed[2],
    baseCommit: field("WTBASE"),
    tip: field("WTTIP"),
    branchTip: field("WTBR"),
    // The flag is the verified effect, not the exit code: a prune that left the record behind
    // (a locked worktree, for one) did not clear the obstruction this script exists to clear.
    pruned: field("WTPRUNED") === "1",
    pruneFailure: field("WTPRUNEFAIL"),
    output,
  };
}

function laneCreateScript(dir: string, lane: string, branch: string, explicitBase?: string): string {
  return [
    baseResolveScript(dir, explicitBase),
    `[ -n "$BASE" ] || { echo 'WT:no-base'; exit 0; }`,
    `BASEC=$(git -C '${dir}' rev-parse "$BASE^{commit}" 2>/dev/null)`,
    `OUT=$(git -C '${dir}' worktree add '${lane}' -B '${branch}' "$BASE" 2>&1); CODE=$?`,
    `TIP=$(git -C '${lane}' rev-parse HEAD 2>/dev/null)`,
    // `-B` writes the branch before git checks the path, so a failed add can leave a branch
    // behind. Read it after the attempt instead of asserting that nothing was touched.
    `BRTIP=$(git -C '${dir}' rev-parse --verify --quiet 'refs/heads/${branch}^{commit}' 2>/dev/null)`,
    `printf 'WT:%s:%s\\nWTBASE:%s\\nWTTIP:%s\\nWTBR:%s\\n' "$CODE" "$BASE" "$BASEC" "$TIP" "$BRTIP"`,
    `printf '%s\\n' "$OUT" | tail -3`,
  ].join("\n");
}

function laneResumeScript(dir: string, lane: string, branch: string): string {
  return [
    `BR='${branch}'`,
    `DIR='${dir}'`,
    // A registration for this lane path whose directory is gone blocks `worktree add`
    // ("missing but already registered worktree"). Prune that stale administrative record,
    // never a directory, and let the plain add retry. A present directory is never pruned.
    `REG=$(git -C "$DIR" worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p' | grep -cxF '${lane}')`,
    `PRUNED=0`,
    `PRUNE_DETAIL=`,
    // A prune exit status alone is not clearance: a locked registration survives a successful
    // prune. Re-read the list, and report the registration as pruned only when it is gone.
    `if [ "$REG" != "0" ] && [ ! -e '${lane}' ]; then`,
    `  PO=$(git -C "$DIR" worktree prune 2>&1); PC=$?`,
    `  REG=$(git -C "$DIR" worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p' | grep -cxF '${lane}')`,
    `  if [ "$PC" = "0" ] && [ "$REG" = "0" ]; then PRUNED=1; else`,
    `    if [ -n "$PO" ]; then PRUNE_DETAIL=$PO; else PRUNE_DETAIL="git worktree prune exited $PC and the registration for the lane survived"; fi`,
    `  fi`,
    `fi`,
    `PRUNE_DETAIL=$(printf '%s' "$PRUNE_DETAIL" | tr '\\n\\t' '  ' | cut -c1-200)`,
    `OUT=$(git -C "$DIR" worktree add '${lane}' "$BR" 2>&1); CODE=$?`,
    `TIP=$(git -C '${lane}' rev-parse HEAD 2>/dev/null)`,
    `printf 'WT:%s:%s\\nWTTIP:%s\\nWTPRUNED:%s\\nWTPRUNEFAIL:%s\\n' "$CODE" "$BR" "$TIP" "$PRUNED" "$PRUNE_DETAIL"`,
    `printf '%s\\n' "$OUT" | tail -3`,
  ].join("\n");
}

/**
 * The next action that can clear a lane-resume refusal. Git's own add output names the
 * obstruction, so the action is chosen from it: re-running a prune that already ran, or that
 * cannot drop a locked record, is an action that has already failed.
 */
function resumeNextAction(lane: string, branch: string, dir: string, detail: string): string {
  if (/locked worktree/i.test(detail))
    return `git keeps a locked registration at ${lane}; unlock it and prune it (git worktree unlock '${lane}', then git worktree prune in ${dir}).`;
  if (/already registered/i.test(detail))
    return `git still registers a worktree at ${lane}; inspect it with git worktree list --porcelain in ${dir} and remove that entry.`;
  if (/already exists/i.test(detail))
    return `something other than this lane's worktree occupies ${lane}; move it aside (or delete it if it holds no work).`;
  if (/already used by worktree|already checked out/i.test(detail))
    return `the branch is live in another checkout; release that checkout (git worktree remove --force on it, or merge it).`;
  if (/could not create leading directories|not a directory|is a directory/i.test(detail))
    return `the path above ${lane} cannot hold a directory; move the file that occupies it aside.`;
  if (/invalid reference|not a valid|unknown revision|no commits/i.test(detail))
    return `branch ${branch} is not usable as written; inspect it with git branch --list '${branch}'.`;
  if (/permission denied|read-only file system/i.test(detail))
    return `the filesystem refuses the write named above; fix that permission in ${dir}.`;
  return `inspect the obstruction git reported above (branch ${branch} is intact).`;
}

async function runLaneScript(ctx: any, script: string): Promise<{ ok: true; text: string } | { ok: false; text: string }> {
  try {
    const outcome = await ctx.executeTool("bash", { command: script });
    if (outcome?.isError) return { ok: false, text: toolText(outcome) || "bash is unavailable in this session" };
    return { ok: true, text: toolText(outcome) };
  } catch (error: any) {
    return { ok: false, text: error?.message ?? "bash failed" };
  }
}

/** The lane's current HEAD, read before cleanup so the tip survives the worktree. */
async function readLaneTip(ctx: any, lane: string): Promise<string | null> {
  if (!hasBashTool(ctx)) return null;
  const result = await runLaneScript(ctx, `git -C '${safeQuote(lane)}' rev-parse HEAD 2>/dev/null`);
  const value = result.ok ? result.text.trim().split("\n")[0] : "";
  return /^[0-9a-f]{7,40}$/i.test(value) ? value : null;
}

/** The branch's committed tip: the last known work of a lane whose directory is already gone. */
async function readBranchTip(ctx: any, branch: string): Promise<string | null> {
  if (!hasBashTool(ctx)) return null;
  const result = await runLaneScript(ctx, `git -C '${safeQuote(ctx.cwd)}' rev-parse --verify --quiet 'refs/heads/${safeQuote(branch)}^{commit}' 2>/dev/null`);
  const value = result.ok ? result.text.trim().split("\n")[0] : "";
  return /^[0-9a-f]{7,40}$/i.test(value) ? value : null;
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

function verificationSkillPath(scopeDir: string): string | null {
  const skillsDir = path.join(scopeDir, ".pi", "skills");
  let names: string[];
  try {
    names = fs.readdirSync(skillsDir);
  } catch {
    return null;
  }
  for (const name of names.sort()) {
    if (!name.startsWith("verify-")) continue;
    const candidate = path.join(skillsDir, name, "SKILL.md");
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function hasVerificationSkill(scopeDir: string): boolean {
  return verificationSkillPath(scopeDir) !== null;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

/** Cap one section body so joined sections always fit the stored summary. */
function truncateReviewSection(body: string, limit: number): string {
  const trimmed = body.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1)}…` : trimmed;
}

/** Two axes, each with its own verdict and evidence, formatted as separate sections. */
function formatReviewAxes(standards: ReviewAxis, spec: ReviewAxis): string {
  const standardsBody = truncateReviewSection(standards.findings, REVIEW_AXIS_FINDINGS_LIMIT);
  const specBody = truncateReviewSection(spec.findings, REVIEW_AXIS_FINDINGS_LIMIT);
  return `### STANDARDS (${standards.ok ? "PASS" : "FAIL"})\n${standardsBody}\n\n### SPEC (${spec.ok ? "PASS" : "FAIL"})\n${specBody}`;
}

/** The stored verdict summary: both axis sections, then any extra summary the head supplied. */
function formatReviewSummary(standards: ReviewAxis, spec: ReviewAxis, extra?: string): string {
  const parts = [formatReviewAxes(standards, spec)];
  if (isNonEmptyString(extra)) parts.push(`### SUMMARY\n${truncateReviewSection(extra, REVIEW_SUMMARY_EXTRA_LIMIT)}`);
  return parts.join("\n\n").slice(0, REVIEW_SUMMARY_LIMIT);
}

/** One-line axis status for ledger event notes and `/factory tasks`. */
function reviewAxesTag(review: ReviewVerdict, separator = " "): string {
  if (!review.standards || !review.spec) return "";
  return `standards=${review.standards.ok ? "PASS" : "FAIL"}${separator}spec=${review.spec.ok ? "PASS" : "FAIL"}`;
}

/** Schema for one review axis; the two axes share shape but not verdict. */
function reviewAxisSchema(description: string) {
  return Type.Object(
    {
      ok: Type.Boolean({ description: "Whether this axis passes" }),
      findings: Type.String({
        minLength: 1,
        description: "Findings/evidence: file:line citations for Standards, requirement citations for Spec, or clean with evidence",
      }),
    },
    { description },
  );
}

/**
 * Resolve the author session id for a task commit: explicit recorded authorSessionId, commit
 * trailer `Factory-Author-Session: <id>`, or (when neither was recorded yet) the caller's own
 * session id if available.
 */
async function resolveAuthorSessions(
  task: Task,
  taskCommit: string,
  ctx?: any,
): Promise<Set<string>> {
  const authors = new Set<string>();
  if (isNonEmptyString(task.authorSessionId)) authors.add(task.authorSessionId.trim());
  const trailerAuthor = await commitAuthorSession(ctx, taskCommit, task);
  if (trailerAuthor) authors.add(trailerAuthor);
  return authors;
}

/**
 * Cold-review gate check. A review verdict satisfies the merge gate only when:
 * 1. A review verdict exists with ok === true on the exact candidate commit;
 * 2. It carries separate `standards` and `spec` axis verdicts, each with findings/evidence, and
 *    both axes pass: a pass on one axis never masks a failure on the other;
 * 3. It carries a non-empty `reviewerSessionId` proving a fresh reviewer context issued it;
 * 4. `reviewerSessionId` is strictly different from the author session (both the task's recorded
 *    `authorSessionId` and any `Factory-Author-Session` trailer on the commit);
 * 5. If `authorSessionId` was never recorded and no commit trailer names one, `canMerge` refuses
 *    when the reviewer session matches the calling session (fail-closed against self-approval).
 */
async function checkColdReview(
  task: Task,
  taskCommit: string,
  ctx?: any,
): Promise<{ ok: true; review: ReviewVerdict } | { ok: false; detail: string }> {
  const review = task.review;
  if (!review)
    return {
      ok: false,
      detail: `lacks a cold review verdict at ${taskCommit}`,
    };
  if (!review.standards || !review.spec)
    return {
      ok: false,
      detail: `cold review verdict at ${review.commit} lacks separate Standards and Spec axis verdicts`,
    };
  const standards = review.standards;
  const spec = review.spec;
  if (!standards.ok || !spec.ok || !review.ok) {
    const axes = `STANDARDS: ${standards.ok ? "PASS" : "FAIL"}, SPEC: ${spec.ok ? "PASS" : "FAIL"}`;
    const failed = [!standards.ok ? "STANDARDS" : null, !spec.ok ? "SPEC" : null].filter(Boolean).join(" and ");
    return {
      ok: false,
      detail: failed
        ? `failed cold review on ${failed} (${axes}) at ${review.commit}`
        : `has a failing cold review verdict (ok=false) at ${review.commit}`,
    };
  }
  const reviewCommit = (await canonicaliseStoredCommit(ctx, review.commit, task)) ?? review.commit;
  if (reviewCommit !== taskCommit)
    return {
      ok: false,
      detail: `cold review verdict is stale at ${reviewCommit} vs ${taskCommit}`,
    };
  const reviewerSession = isNonEmptyString(review.reviewerSessionId) ? review.reviewerSessionId.trim() : "";
  if (!reviewerSession)
    return {
      ok: false,
      detail: `cold review verdict at ${taskCommit} has no reviewerSessionId`,
    };
  const authorSessions = await resolveAuthorSessions(task, taskCommit, ctx);
  if (authorSessions.has(reviewerSession))
    return {
      ok: false,
      detail: `cold review verdict at ${taskCommit} came from the author session (${reviewerSession}); review must come from a fresh context that did not author the commit`,
    };
  const callerSession = currentSessionId(ctx);
  if (authorSessions.size === 0 && callerSession && callerSession === reviewerSession)
    return {
      ok: false,
      detail: `cold review verdict at ${taskCommit} matches the current session (${reviewerSession}) with no separate author session recorded; review must come from a fresh context that did not author the commit`,
    };
  return { ok: true, review };
}

async function canMerge(
  taskId: string,
  task: Task | null,
  scopeDir: string,
  ctx?: any,
): Promise<{ ok: boolean; reason: string; commit?: string | null }> {
  if (!task)
    return {
      ok: false,
      reason: `Unknown task "${taskId}". Next: ensureWorktree("${taskId}"), then planVerdict("${taskId}","small"|"architecture",why).`,
    };
  if (task.status === "paused")
    return { ok: false, reason: `Task "${taskId}" is paused. Next: setStatus("${taskId}","running"), then canMerge("${taskId}").` };
  if (task.status === "abandoned")
    return { ok: false, reason: `Task "${taskId}" was abandoned. Terminal. Next: open a new task.` };
  if (task.status === "merged")
    return { ok: false, reason: `Task "${taskId}" already merged. Terminal. Next: open a new task.` };
  if (!task.commit)
    return { ok: false, reason: `Task "${taskId}" has no commit. Next: setStatus("${taskId}","reviewing",<lane-commit>), then canMerge("${taskId}").` };
  const taskCommit = await canonicaliseStoredCommit(ctx, task.commit, task);
  if (!taskCommit)
    return { ok: false, reason: `Task "${taskId}" has no commit. Next: setStatus("${taskId}","reviewing",<lane-commit>), then canMerge("${taskId}").` };
  if (!task.size)
    return {
      ok: false,
      reason: `Task "${taskId}" has no size verdict. Next: planVerdict("${taskId}","small"|"architecture",why).`,
    };
  if (task.size === "architecture" && !planExists(scopeDir, taskId))
    return {
      ok: false,
      reason: `Task "${taskId}" is architecture-sized and has no plan at ${path.join(PLAN_REL, `${safeTaskId(taskId)}.md`)}. Next: dispatch a fresh planner subagent to write that plan.`,
    };
  const checkCommit = task.check?.commit ? await canonicaliseStoredCommit(ctx, task.check.commit, task) : null;
  const gap = checkRequirement(task, scopeDir, taskCommit, checkCommit);
  if (gap)
    return {
      ok: false,
      reason: `Task "${taskId}" has ${gap}. Next: runCheck("${taskId}"), then obtain a cold review at ${taskCommit}.`,
    };
  const coldReview = await checkColdReview(task, taskCommit, ctx);
  if (!coldReview.ok)
    return {
      ok: false,
      reason: `Task "${taskId}" ${coldReview.detail}. Next: dispatch a fresh cold reviewer subagent (different session from author) to review ${taskCommit} and call recordReview("${taskId}",${taskCommit},<ok>,<reviewerSessionId>) with standards and spec axis verdicts (each with findings/evidence), passing ok: true only when the reviewer's VERDICT is PASS (Verify included) and both axes pass.`,
    };
  if (task.blocker)
    return { ok: false, reason: `Task "${taskId}" has an unresolved blocker. Next: resolve it, then canMerge("${taskId}").` };
  return {
    ok: true,
    commit: taskCommit,
    reason: `Task "${taskId}" meets the merge gate at ${taskCommit}${task.baseBranch ? ` on base ${task.baseBranch}` : ""} (cold review by session ${coldReview.review.reviewerSessionId}).`,
  };
}

async function missingRequirements(taskId: string, task: Task, scopeDir: string, ctx?: any): Promise<string[]> {
  const missing: string[] = [];
  const taskCommit = await canonicaliseStoredCommit(ctx, task.commit, task);
  if (task.size === "architecture" && !planExists(scopeDir, taskId)) missing.push("plan");
  const checkCommit = task.check?.commit ? await canonicaliseStoredCommit(ctx, task.check.commit, task) : null;
  if (checkRequirement(task, scopeDir, taskCommit, checkCommit)) missing.push("check");
  if (!taskCommit) {
    missing.push("review");
  } else {
    const coldReview = await checkColdReview(task, taskCommit, ctx);
    if (!coldReview.ok) missing.push("review");
  }
  return missing;
}

function takeTaskZero(scopeDir: string): string {
  const p = path.join(scopeDir, TASK_ZERO_REL);
  let brief: string;
  try {
    brief = fs.readFileSync(p, "utf-8").trim();
  } catch {
    return "";
  }
  if (hasVerificationSkill(scopeDir)) {
    try {
      fs.rmSync(p);
    } catch {
      // a stale brief costs one extra line until the next start
    }
    return "";
  }
  return brief;
}

// One default-branch probe shared by the merge gate and the lane opener, so the two
// can never disagree on what the base is. Takes an already-quoted dir.
function baseResolveScript(quotedDir: string, explicitBase?: string): string {
  if (explicitBase) return `BASE='${safeQuote(explicitBase)}'`;
  return [
    // --abbrev-ref alone echoes the input name on failure, so every probe verifies first.
    `BASE=$(git -C '${quotedDir}' symbolic-ref --short -q refs/remotes/origin/HEAD 2>/dev/null)`,
    `[ -n "$BASE" ] || { git -C '${quotedDir}' rev-parse --verify --quiet refs/heads/main >/dev/null && BASE=main; }`,
    `[ -n "$BASE" ] || { git -C '${quotedDir}' rev-parse --verify --quiet refs/heads/master >/dev/null && BASE=master; }`,
  ].join("\n");
}

// The tool confirms the merge rather than performing it: the head owns git and gh. One bash call
async function commitOnBase(
  ctx: any,
  commit: string | null,
  explicitBase?: string,
): Promise<{ on: boolean; base: string }> {
  if (!commit) return { on: false, base: "" };
  const dir = safeQuote(ctx.cwd);
  const resolve = baseResolveScript(dir, explicitBase);
  const command = [
    resolve,
    `if git -C '${dir}' merge-base --is-ancestor ${commit} "$BASE" 2>/dev/null; then echo "REACHED:$BASE"; else echo "MISSING:$BASE"; fi`,
  ].join("\n");
  try {
    const outcome = await ctx.executeTool("bash", { command });
    const text = toolText(outcome).trim();
    const line = text.split("\n").filter((l) => l.startsWith("REACHED:") || l.startsWith("MISSING:")).pop();
    if (!line) return { on: false, base: "" };
    const [verdict, base] = line.split(":");
    return { on: verdict === "REACHED", base: base || "" };
  } catch {
    return { on: false, base: "" };
  }
}

// A recorded commit has to be one this repo knows, and every tool/gate must store and compare the
// same canonical identity (the full commit SHA from `git rev-parse --verify "<sha>^{commit}"`) so
// short and full SHAs for the same commit can never disagree. Resolves in the task's live lane
// worktree when present, falling back to ctx.cwd.
function commitResolveDir(ctx: any, task: Task | null | undefined): string {
  const lanePath = task?.lane?.state === "live" ? task.lane.path : null;
  if (lanePath) {
    try {
      if (fs.statSync(lanePath).isDirectory()) return lanePath;
    } catch {
      // fall through to scope dir
    }
  }
  return ctx.cwd;
}

async function resolveCommit(ctx: any, commit: string, task?: Task | null): Promise<string | null> {
  const raw = typeof commit === "string" ? commit.trim() : "";
  if (!raw || /[\n\r\0]/.test(raw)) return null;
  const dir = safeQuote(commitResolveDir(ctx, task));
  const sha = safeQuote(raw);
  const command = `RESOLVED=$(git -C '${dir}' rev-parse --verify --quiet '${sha}^{commit}' 2>/dev/null) && [ -n "$RESOLVED" ] && printf 'EXISTS:%s\\n' "$RESOLVED" || echo MISSING`;
  try {
    const outcome = await ctx.executeTool("bash", { command });
    if (outcome?.isError) return null;
    const text = toolText(outcome).trim();
    for (const line of text.split("\n")) {
      if (line.startsWith("EXISTS:")) {
        const resolved = line.slice("EXISTS:".length).trim();
        if (resolved) return resolved;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Canonicalise a commit already stored on a task (e.g. from before this fix or a direct ledger
 * write) so gate comparisons operate on canonical values only. When ctx is absent or git cannot
 * resolve the stored string, falls back to the stored value.
 */
async function canonicaliseStoredCommit(
  ctx: any,
  commit: string | null | undefined,
  task?: Task | null,
): Promise<string | null> {
  if (!commit) return null;
  if (!ctx?.executeTool) return commit;
  return (await resolveCommit(ctx, commit, task)) ?? commit;
}

function headSection(scopeDir: string, config: string, taskZero: string): string {
  const verifySkill = verificationSkillPath(scopeDir);
  return [
    roleBrief("head"),
    `You are running inside factory mode for ${scopeDir}.`,
    `Factory config: ${config}`,
    `Agreed roles for this repo: ${agreedRoles(config).join(", ")}. Optional roles are opted in for consequential requests; the human can override per request.`,
    `Head rules. You dispatch; you do not implement, you do not verify, and you do not review your own task. Call planVerdict(taskId, "small" | "architecture", why) before any build work, open the lane with ensureWorktree(taskId), then dispatch workers and cold reviewers directly with Pi's native subagent tool (agent="delegate", async=false, cwd=<lane>, skill=false).`,
    `Mechanics. Use the factory tools. planVerdict(taskId, size, why) records the intake verdict and nothing else sets a size. ensureWorktree(taskId) opens the task's lane at .pi/factory/worktrees/<taskId> from the base branch and records it on the task (one per task): pass that lane path as cwd to subagent and runCheck defaults to it, so never run git worktree add yourself. setStatus(taskId, status, commit?, authorSessionId?) moves lifecycle and records the commit/author session; merged only comes from mergeTask. runCheck(taskId) runs this repo's configured check in one bash call and records the commit, exit code, and whether the tree was clean. recordReview(taskId, commit, ok, reviewerSessionId?, standards?, spec?, summary?) records a cold review verdict on an exact commit and refuses any verdict from the author's session; approval requires both standards:{ok,findings} and spec:{ok,findings} axes, so pass ok: verdict === "PASS" && standards.ok && spec.ok (a VERDICT: FAIL, including VERIFY: FAIL with both axes passing, means ok: false) and never a single combined "looks fine". canMerge(taskId) checks the merge gate. mergeTask(taskId) merges only when the gate passes. cleanupTask(taskId) with no path removes the recorded lane. requestHuman(taskId, question, context, urgency, format) asks the human about true blockers and one-way doors only. doneForNow(taskId, summary) parks a task with a done/next summary.`,
    `Direct subagent dispatch. Pass agent="delegate", async=false, cwd=<lane>, and skill=false (never skill=true, never omitted): pass the commit protocol path below in worker briefs, and the project verification skill path below in cold reviewer briefs when present. Delegate exposes built-in tools only (no factory extension tools): ask the cold reviewer to return one fresh-context message with separate ### STANDARDS (findings citing file:line, or clean with evidence), ### SPEC (findings citing the requirement, or clean with evidence), and ### VERIFY sections, plus a VERDICT block with per-axis verdicts and the exact commit SHA. Then the head calls recordReview(taskId, commit, ok: verdict === "PASS" && standards.ok && spec.ok, reviewerSessionId, {ok,findings} standards, {ok,findings} spec, summary) with the child run/session id from the subagent dispatch result (not self-reported text), carrying both axes into the ledger.`,
    (() => {
      const stdCommit = standardCommitSkillPath();
      const stdNote = stdCommit
        ? ` (also documented in ${stdCommit})`
        : ` (optional standard-commit skill not installed; set FACTORY_STANDARD_COMMIT_SKILL or install ~/.agents/skills/standard-commit/SKILL.md to reference it)`;
      return `Commit protocol: ${commitProtocolPath()}. Read it before any commit. It adds the recorded factory identity (the guard compares git config and every commit against the identity in .pi/factory.json), the per-workspace scope set (commitScopes in that same config, defaulting to factory, docs, agents, skills), the local hook, and the pre-merge range check to the conventional-commit standards${stdNote}. Pass this path in worker briefs.`;
    })(),
    `Code tasks open PRs and merge with gh without routine permission prompts. Never pass --delete-branch to gh pr merge while the lane worktree is checked out (git exits 1 on an in-use branch): merge without --delete-branch, update the base branch, call mergeTask(taskId), then in a separate turn call cleanupTask(taskId) to remove the worktree and delete both the local and origin remote lane branches.`,
    `Merge gate. A passing runCheck at the exact commit (when a check is configured) and a cold review verdict (recordReview) from a fresh reviewer session distinct from the author session are required. The verdict must carry separate Standards and Spec axes with findings/evidence, and both must pass: one axis passing never covers the other, and a single combined "looks fine" is refused. The reviewer's overall VERDICT must also be PASS (Verify included), so VERIFY: FAIL with both axes passing is recorded as ok: false. Architecture-sized work also needs a per-task plan at ${PLAN_REL}/<taskId>.md. New commits invalidate stale checks and reviews. Merge with mergeTask, which refuses while the gate fails. Never report success while required checks or cold review are missing or failures stand.`,
    `Pause sets status paused and blocks merge, leaving work alone. Stop means setStatus(taskId,"abandoned") first, then cleanup: release worktrees, preserve work still needed, surface incomplete work. Never report completion falsely.`,
    verifySkill
      ? `Verification skill present at ${verifySkill}. Pass its path (and its skill directory ${path.dirname(verifySkill)} for skill-relative files) to the cold reviewer; the head does not verify.`
      : `Task zero. No verification skill exists yet. Generate one with the create-verification skill and prove it on one feature before doing anything else.`,
    taskZero,
    `Planning. Record the verdict with planVerdict(taskId, "small" | "architecture", why) before any build work. An architecture verdict requires a per-task plan at ${PLAN_REL}/<taskId>.md before merging. A small verdict dispatches directly.`,
  ]
    .filter((line) => line.trim())
    .join("\n");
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
    if (ctx?.cwd) persistMode(ctx.cwd, on);
    syncStatus(ctx);
    ctx?.ui?.notify?.(on ? "Factory mode on. Every message now runs through the head." : "Factory mode off.", "info");
  };

  const restoreMode = (ctx: any) => {
    const entries = ctx?.sessionManager?.getBranch?.() || ctx?.sessionManager?.getEntries?.() || [];
    modeOn = false;
    let recorded = false;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (entry?.type !== "custom" || entry?.customType !== MODE_ENTRY) continue;
      modeOn = entry?.data?.mode === "on";
      recorded = true;
      break;
    }
    if (!recorded && ctx?.cwd) modeOn = persistedMode(ctx.cwd) ?? false;
    syncStatus(ctx);
  };

  pi.on("session_start", (_event: any, ctx: any) => {
    restoreMode(ctx);
  });

  // The harness is a process resource: shutdown closes it. `close()` is not a commit, so a
  // committed task is already stored and the next process resumes whatever ran.
  pi.on("session_shutdown", async (_event: any, _ctx: any) => {
    await closeStores();
  });

  pi.on("session_tree", (_event: any, ctx: any) => {
    restoreMode(ctx);
  });

  pi.on("input", (event: any, ctx: any) => {
    if (event?.source === "extension") return;
    const text = String(event?.text || "").trim();
    if (!text) return;
    if (modeOn && DEACTIVATING.some((r) => r.test(text))) setMode(false, ctx);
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
    const section = headSection(cwd, config, takeTaskZero(cwd));
    if (sections && typeof sections === "object") {
      sections.factory = section;
      return;
    }
    const base = event?.systemPrompt ? `${event.systemPrompt}\n\n` : "";
    return { systemPrompt: `${base}${section}` };
  });

  pi.registerTool(durableTool({
    name: "planVerdict",
    label: "Record size verdict",
    description:
      "Record whether a task is small or architecture-sized, and why. The only way a task gets a size; required before merging.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Factory task id" }),
      size: Type.Union([Type.Literal("small"), Type.Literal("architecture")], {
        description: "Intake verdict",
      }),
      why: Type.String({ minLength: 1, description: "Why the request is that size" }),
    }),
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const task = await readTask(ctx.cwd, params.taskId);
      if (task && (task.status === "paused" || task.status === "abandoned"))
        return textResult(`Refused: task "${params.taskId}" is ${task.status}.`, { taskId: params.taskId });
      // Only a downgrade is refused once a commit or lane work has started. Raising small to
      // architecture tightens the gate (a plan becomes required), and refusing it would freeze a
      // task at the smaller rules after the work turned out to be a redesign.
      if (
        task?.size === "architecture" &&
        params.size === "small" &&
        (task.commit || task.lane?.state === "live")
      )
        return textResult(
          `Refused: "${params.taskId}" already started work under a "${task.size}" verdict. A verdict cannot shrink after build work starts.`,
          { taskId: params.taskId, size: task.size },
        );
      const result = await updateTask(
        ctx.cwd,
        params.taskId,
        (t) => {
          t.size = params.size;
          t.why = params.why;
        },
        { event: { kind: "running", commit: task?.commit ?? null, note: `size=${params.size}: ${params.why}` } },
      );
      return textResult(
        `Recorded size verdict "${params.size}" for "${params.taskId}" at event-${result.eventCount}: ${params.why}`,
        { taskId: params.taskId, size: params.size },
      );
    },
  }));

  pi.registerTool(durableTool({
    name: "ensureWorktree",
    label: "Ensure task worktree",
    description:
      "Open the factory-owned lane for a task at .pi/factory/worktrees/<taskId> from the base branch and record it on the task. One lane per task; idempotent. Call before dispatching builders.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Factory task id" }),
      base: Type.Optional(
        Type.String({ minLength: 1, description: "Base ref to open the lane from. Defaults to the base recorded on the task, then the repo default branch." }),
      ),
    }),
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      if (params.base && /[\n\r]/.test(params.base))
        return textResult(`Refused: invalid base "${params.base}".`, { taskId: params.taskId });
      const task = await readTask(ctx.cwd, params.taskId);
      if (task && (task.status === "paused" || task.status === "abandoned"))
        return textResult(`Refused: task "${params.taskId}" is ${task.status}.`, { taskId: params.taskId });
      const lane = lanePathFor(ctx.cwd, params.taskId);
      const branch = laneBranchFor(params.taskId);
      // The base is a write-once fact: changing it after a lane opened would invalidate every
      // approval that covers work cut from the old base.
      if (task?.baseBranch && params.base && params.base !== task.baseBranch)
        return textResult(
          `Refused: task "${params.taskId}" is based on "${task.baseBranch}"; ensureWorktree was asked for "${params.base}". A recorded base cannot change. Next: call ensureWorktree("${params.taskId}") with no base.`,
          { taskId: params.taskId, base: task.baseBranch },
        );
      const probe = await probeLane(ctx, lane, branch, params.base);
      if (probe.kind === "unreadable")
        return textResult(`Lane not inspected: ${probe.detail}. Nothing recorded.`, { taskId: params.taskId });
      const recordLane = async (next: {
        state: "live" | "dead";
        tip: string | null;
        baseBranch: string | null;
        baseCommit?: string | null;
        event?: { kind: string; commit?: string | null; note: string };
      }) =>
        updateTask(
          ctx.cwd,
          params.taskId,
          (t) => {
            const recordedBase = t.baseBranch ?? next.baseBranch;
            // Only a live lane pins the task's base: a refused open must not make a later, valid
            // explicit base look like a change to an already-recorded fact.
            if (next.state === "live") t.baseBranch = recordedBase;
            // The lane's base is the one the worktree was actually opened from. A refused attempt
            // records a dead lane but must not freeze its base: the next successful open from a
            // different base would otherwise keep the refused attempt's value here while the task
            // base names the base the worktree really came from.
            const laneBase =
              next.state === "live"
                ? next.baseBranch ?? t.lane?.baseBranch ?? recordedBase
                : t.lane?.baseBranch ?? next.baseBranch ?? recordedBase;
            t.lane = {
              path: lane,
              branch,
              baseBranch: laneBase,
              baseCommit: t.lane?.baseCommit ?? next.baseCommit ?? null,
              tip: next.tip,
              state: next.state,
              at: new Date().toISOString(),
            };
          },
          next.event ? { event: next.event } : {},
        );
      if (probe.kind === "dead") {
        // Diagnose and stop: this tool never deletes or repairs a directory it does not own.
        await recordLane({
          state: "dead",
          tip: task?.lane?.tip ?? null,
          baseBranch: task?.baseBranch ?? params.base ?? probe.defaultBase,
          event: { kind: "lane-dead", commit: task?.commit ?? null, note: `${lane}: ${probe.detail}` },
        });
        return textResult(
          `Refused: the lane path ${lane} is not this task's worktree (${probe.detail}). Nothing was deleted or repaired. Next: move that directory aside, then call ensureWorktree("${params.taskId}") again.`,
          { taskId: params.taskId, lane, state: "dead" },
        );
      }
      if (probe.kind === "live") {
        // A refresh writes the observed tip, but adds no event: opening the same live lane twice
        // is an idempotent read of git, not new work.
        const result = await recordLane({
          state: "live",
          tip: probe.head,
          baseBranch: task?.baseBranch ?? params.base ?? probe.defaultBase,
        });
        return textResult(
          `Task "${params.taskId}" already has a live lane at ${lane} on branch ${branch} (tip ${shortSha(probe.head)}, base ${result.task.baseBranch ?? "unknown"}, event-${result.eventCount}).`,
          { taskId: params.taskId, lane, state: "live", tip: probe.head },
        );
      }
      if (probe.checkedOutAt && probe.checkedOutAt !== lane) {
        // The branch is someone else's checkout: record the exact obstruction and never force it.
        await recordLane({
          state: "dead",
          tip: probe.branchTip,
          baseBranch: task?.baseBranch ?? params.base ?? probe.defaultBase,
          event: {
            kind: "lane-dead",
            commit: task?.commit ?? null,
            note: `${lane}: branch ${branch} checked out at ${probe.checkedOutAt}`,
          },
        });
        return textResult(
          `Refused: branch ${branch} is checked out at ${probe.checkedOutAt}, so the lane at ${lane} cannot be opened without forcing a second checkout. Nothing was forced. Next: remove that worktree (git worktree remove --force '${safeQuote(probe.checkedOutAt)}') or merge it, then call ensureWorktree("${params.taskId}") again.`,
          { taskId: params.taskId, lane, state: "dead", branch },
        );
      }
      if (!hasBashTool(ctx))
        return textResult(
          probe.branchTip
            ? `No bash tool in this session. Resume the lane manually: git worktree add '${safeQuote(lane)}' '${safeQuote(branch)}'. Nothing recorded.`
            : `No bash tool in this session. Open the lane manually: git worktree add '${safeQuote(lane)}' -B '${safeQuote(branch)}' <base>. Nothing recorded.`,
          { taskId: params.taskId },
        );
      const dir = safeQuote(ctx.cwd);
      const wt = safeQuote(lane);
      const br = safeQuote(branch);
      if (probe.branchTip) {
        // The branch has commits the lane must keep, so the dead state and its last known tip are
        // recorded before the resume. `worktree add` without -B never rewrites the branch.
        await recordLane({
          state: "dead",
          tip: probe.branchTip,
          baseBranch: task?.baseBranch ?? params.base ?? probe.defaultBase,
          event: { kind: "lane-dead", commit: task?.commit ?? null, note: `${lane} missing; branch ${branch} at ${shortSha(probe.branchTip)}` },
        });
        const resumed = await runLaneScript(ctx, laneResumeScript(dir, wt, br));
        if (!resumed.ok)
          return textResult(`Lane not resumed: ${resumed.text}. The lane is recorded dead at ${shortSha(probe.branchTip)}.`, {
            taskId: params.taskId,
            lane,
            state: "dead",
          });
        const add = parseLaneAdd(resumed.text);
        // Record the exact add failure and refuse with the next action: the stale registration
        // this call pruned, the remaining git obstruction, or the branch itself.
        const refuseResume = async (detail: string, attempted: LaneAdd | null) => {
          const pruned = attempted?.pruned === true;
          const pruneFailure = attempted?.pruneFailure ?? null;
          await recordLane({
            state: "dead",
            tip: probe.branchTip,
            baseBranch: task?.baseBranch ?? params.base ?? probe.defaultBase,
            event: {
              kind: "lane-dead",
              commit: task?.commit ?? null,
              note: `resume failed at ${lane}: ${detail}${pruneFailure ? ` (prune did not clear it: ${pruneFailure})` : ""}`,
            },
          });
          // A prune is reported only when this call verifiably cleared the stale registration.
          // A failed or surviving prune is carried as the reason, never offered again as advice.
          let pruneNote = "";
          if (pruned)
            pruneNote = `The stale registration for ${lane} was pruned in this call, so the remaining obstruction is not that record. `;
          else if (pruneFailure)
            pruneNote = `The prune in this call did not clear the record for ${lane} (${pruneFailure}). `;
          return textResult(
            `Refused: the lane at ${lane} could not be resumed on branch ${branch} (${detail}). The branch is untouched at ${shortSha(probe.branchTip)}. ${pruneNote}Next: ${resumeNextAction(lane, branch, safeQuote(ctx.cwd), detail)} Then call ensureWorktree("${params.taskId}") again.`,
            { taskId: params.taskId, lane, state: "dead", branch },
          );
        };
        if (!add) return refuseResume("no WT line", null);
        if (add.code !== "0" || !add.tip) return refuseResume((add.output || resumed.text).slice(-300) || "no WT line", add);
        // The marker's ref is the branch the add actually asked git for: it must be this lane's
        // branch, not an unset shell variable expanded to nothing.
        if (add.ref !== branch)
          return refuseResume(`the add reported branch ${add.ref || "(none)"}, expected ${branch}`, add);
        if (add.tip !== probe.branchTip) {
          const detail = `resumed HEAD ${shortSha(add.tip)} does not match branch tip ${shortSha(probe.branchTip)}`;
          await recordLane({
            state: "dead",
            tip: probe.branchTip,
            baseBranch: task?.baseBranch ?? params.base ?? probe.defaultBase,
            event: { kind: "lane-dead", commit: task?.commit ?? null, note: `${lane}: ${detail}` },
          });
          return textResult(
            `Refused: ${detail} at ${lane}. The worktree was not accepted as the lane; the branch is unchanged. Next: inspect ${branch}, then call ensureWorktree("${params.taskId}") again.`,
            { taskId: params.taskId, lane, state: "dead", branch },
          );
        }
        const result = await recordLane({
          state: "live",
          tip: add.tip,
          baseBranch: task?.baseBranch ?? params.base ?? probe.defaultBase,
          event: {
            kind: "lane-resumed",
            commit: task?.commit ?? null,
            note: `lane=${lane} branch=${add.ref} tip=${add.tip}${add.pruned ? " pruned stale registration" : ""}`,
          },
        });
        return textResult(
          `Lane resumed for "${params.taskId}" at ${lane} on branch ${add.ref} (tip ${shortSha(add.tip)}, event-${result.eventCount}). The branch's commits are intact; work there and runCheck defaults to it.`,
          { taskId: params.taskId, lane, state: "live", tip: add.tip },
        );
      }
      const explicitBase = params.base ?? task?.baseBranch;
      const created = await runLaneScript(ctx, laneCreateScript(dir, wt, br, explicitBase));
      if (!created.ok)
        return textResult(`Lane not created: ${created.text}. Nothing recorded.`, { taskId: params.taskId });
      const add = parseLaneAdd(created.text);
      if (!add)
        return textResult(
          `Lane not created: no WT line. Last output:\n${created.text.slice(-300) || "(no output)"}`,
          { taskId: params.taskId },
        );
      if (add.code === "no-base")
        return textResult(
          `Lane not created: no base branch resolves in ${ctx.cwd}. Pass base explicitly, then call ensureWorktree("${params.taskId}") again. Nothing recorded.`,
          { taskId: params.taskId },
        );
      if (add.code !== "0") {
        const detail = add.output || `exit ${add.code}`;
        await recordLane({
          state: "dead",
          tip: null,
          baseBranch: add.ref || task?.baseBranch || params.base || probe.defaultBase,
          event: { kind: "lane-dead", commit: task?.commit ?? null, note: `create failed at ${lane}: ${detail}` },
        });
        // Name what git actually left behind: `-B` creates the branch before the path check.
        const branchNote = add.branchTip
          ? `git created branch ${branch} at ${shortSha(add.branchTip)} before the failure, so it survives this refusal.`
          : `branch ${branch} does not exist.`;
        return textResult(
          `Lane not created at ${lane} from ${add.ref || "no base"}: exit ${add.code}.\n${detail}\nThe task is recorded with a dead lane. ${branchNote} Next: fix the reported obstruction, then call ensureWorktree("${params.taskId}") again.`,
          { taskId: params.taskId, lane, state: "dead" },
        );
      }
      const result = await recordLane({
        state: "live",
        tip: add.tip,
        baseBranch: add.ref,
        baseCommit: add.baseCommit,
        event: { kind: task?.status ?? "running", commit: task?.commit ?? null, note: `lane=${lane} from ${add.ref}` },
      });
      const n = result.eventCount;
      return textResult(
        `Lane created for "${params.taskId}" at ${lane} from ${add.ref} on branch ${branch} (tip ${shortSha(add.tip)}, event-${n}). Work there; runCheck defaults to it.`,
        { taskId: params.taskId, lane, state: "live", tip: add.tip, base: add.ref },
      );
    },
  }));

  pi.registerTool(durableTool({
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
      authorSessionId: Type.Optional(
        Type.String({ minLength: 1, description: "Session id that authored this commit (defaults to caller session or commit trailer)" }),
      ),
    }),
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const task = await readTask(ctx.cwd, params.taskId);
      if (!task) return textResult(`Unknown task "${params.taskId}".`, { taskId: params.taskId });
      if (params.status === "merged")
        return textResult(
          `Refused: merged comes from mergeTask, not setStatus. Call mergeTask("${params.taskId}") after the gate passes.`,
          { taskId: params.taskId },
        );
      // Refused before any write: a status flip carrying an unknown sha would poison the gate.
      // Canonicalise via git rev-parse --verify so short and full SHAs store the same identity.
      let resolvedCommit: string | null = null;
      if (params.commit) {
        resolvedCommit = await resolveCommit(ctx, params.commit, task);
        if (!resolvedCommit)
          return textResult(
            `Refused: commit "${params.commit}" does not exist in this repository. Task "${params.taskId}" stays at ${task.commit ?? "no commit"}.`,
            { taskId: params.taskId, commit: task.commit },
          );
      }
      const explicitAuthor = typeof params.authorSessionId === "string" && params.authorSessionId.trim() ? params.authorSessionId.trim() : null;
      const trailerAuthor = resolvedCommit ? await commitAuthorSession(ctx, resolvedCommit, task) : null;
      const callerSession = currentSessionId(ctx);
      const nextAuthorSession = explicitAuthor ?? trailerAuthor ?? (resolvedCommit ? callerSession : null);
      const result = await updateTask(
        ctx.cwd,
        params.taskId,
        (t) => {
          t.status = params.status;
          if (resolvedCommit) t.commit = resolvedCommit;
          if (nextAuthorSession) t.authorSessionId = nextAuthorSession;
          if (params.status === "abandoned") t.blocker = null;
        },
        {
          event: { kind: params.status, commit: resolvedCommit ?? task.commit },
          settle: params.status === "abandoned" ? "abandoned" : undefined,
        },
      );
      const n = result.eventCount;
      const at = result.task.commit;
      if (params.status === "paused")
        return textResult(
          `Task "${params.taskId}" paused at event-${n} on ${at ?? "no commit"}. Resume: read last 20 log lines plus git log --oneline -5, then continue at the next step.`,
          { taskId: params.taskId, status: params.status, commit: at },
        );
      if (params.status === "running" && n > 1) {
        const ledger = await readLedger(ctx.cwd);
        return textResult(
          `Task "${params.taskId}" resumed. Log tail:\n${eventTail(ledger, params.taskId)}\nNext: git log --oneline -5, then continue at the next step.`,
          { taskId: params.taskId, status: params.status, commit: at },
        );
      }
      return textResult(`Task "${params.taskId}" is now ${params.status}.`, {
        taskId: params.taskId,
        status: params.status,
        commit: at,
      });
    },
  }));

  pi.registerTool(durableTool({
    name: "canMerge",
    label: "Check merge gate",
    description:
      "Check whether a task may merge. Requires a passing check (when configured) and a cold review verdict from a fresh context that did not author the commit.",
    parameters: Type.Object({ taskId: Type.String({ minLength: 1, description: "Factory task id" }) }),
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const gate = await canMerge(params.taskId, await readTask(ctx.cwd, params.taskId), ctx.cwd, ctx);
      return textResult(gate.reason, { taskId: params.taskId, ok: gate.ok });
    },
  }));

  pi.registerTool(durableTool({
    name: "runCheck",
    label: "Run check",
    description:
      "Run the scope's configured check in one bash call and record the commit it measured, the exit code, and whether the tree was clean. A dirty tree cannot prove a commit.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Factory task id" }),
      cwd: Type.Optional(
        Type.String({ minLength: 1, description: "Directory to run in, e.g. the task worktree. Defaults to the scope dir." }),
      ),
    }),
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const task = await readTask(ctx.cwd, params.taskId);
      if (!task) return textResult(`Unknown task "${params.taskId}".`, { taskId: params.taskId });
      if (task.status === "paused" || task.status === "abandoned")
        return textResult(`Refused: task "${params.taskId}" is ${task.status}.`, { taskId: params.taskId });
      const check = readCheckCommand(ctx.cwd);
      if (!check.ok)
        return textResult(
          `Refused: ${check.error}. Fix ${configPath(ctx.cwd)} and run runCheck("${params.taskId}") again.`,
          { taskId: params.taskId, error: check.error },
        );
      const command = check.command;
      if (!command)
        return textResult(
          `No check configured for ${ctx.cwd}. The merge gate therefore rests on the cold review verdict alone. Add {"check": {"command": "npm test"}} to ${configPath(ctx.cwd)} to require a passing check at the reviewed commit.`,
          { taskId: params.taskId, configured: false },
        );
      const lane = task.lane;
      const cwd = params.cwd ?? lane?.path ?? ctx.cwd;
      if (/[\n\r]/.test(cwd)) return textResult(`Refused: invalid cwd "${cwd}".`, { taskId: params.taskId });
      let isDir = false;
      try {
        isDir = fs.statSync(cwd).isDirectory();
      } catch {
        // a cwd that does not exist cannot be measured
      }
      if (!isDir && lane && cwd === lane.path)
        return textResult(
          `Refused: the recorded lane for "${params.taskId}" is gone at ${cwd}. Re-create it with ensureWorktree("${params.taskId}"), then run the check again.`,
          { taskId: params.taskId },
        );
      if (!isDir)
        return textResult(`Refused: cwd "${cwd}" is not an existing directory.`, { taskId: params.taskId });
      if (lane && cwd === lane.path) {
        // A recorded lane that is not the task's worktree would measure someone else's tree, so
        // the check refuses instead of recording a green result for the wrong checkout.
        if (lane.state !== "live")
          return textResult(
            `Refused: the recorded lane for "${params.taskId}" at ${cwd} is recorded ${lane.state}. Run ensureWorktree("${params.taskId}") to reopen or diagnose it, then run the check again.`,
            { taskId: params.taskId, lane },
          );
        const probe = await probeLane(ctx, lane.path, lane.branch);
        if (probe.kind !== "live" || probe.branch !== lane.branch)
          return textResult(
            `Refused: the recorded lane for "${params.taskId}" at ${cwd} is not the task's worktree (${describeLaneProbe(probe, lane.branch)}). Run ensureWorktree("${params.taskId}") to diagnose or reopen it, then run the check again.`,
            { taskId: params.taskId, lane },
          );
      }
      // One bash call, so the recorded commit cannot drift from the work the check measured.
      // Portable timeout: prefer GNU `timeout`, then Homebrew coreutils `gtimeout`, else a pure
      // bash background+watchdog fallback enforcing the same 900s bound without extra binaries.
      const script = [
        `cd '${safeQuote(cwd)}' || { echo 'CHECK:no-cwd:-1:dirty:none'; exit 0; }`,
        `SHA=$(git rev-parse --verify --quiet 'HEAD^{commit}' 2>/dev/null) || SHA=no-commit`,
        // Untracked files are not in the commit under test, so an unrelated scratch file must not
        // make every commit unprovable. Tracked edits are what would falsify the result.
        `DIRTY=$(git status --porcelain --untracked-files=no -- . ':(exclude).pi' 2>/dev/null | head -1)`,
        `run_with_timeout() {`,
        `  local bound="$1"; shift`,
        `  if command -v timeout >/dev/null 2>&1; then timeout "$bound" "$@"; return $?; fi`,
        `  if command -v gtimeout >/dev/null 2>&1; then gtimeout "$bound" "$@"; return $?; fi`,
        `  local flag cpid wpid ec`,
        `  if ! flag=$(mktemp "\${TMPDIR:-/tmp}/factory-timeout.XXXXXX" 2>/dev/null) || [ -z "$flag" ]; then`,
        `    printf 'run_with_timeout: cannot create timeout flag via mktemp in %s\\n' "\${TMPDIR:-/tmp}" >&2`,
        `    return 125`,
        `  fi`,
        `  rm -f "$flag"`,
        `  "$@" &`,
        `  cpid=$!`,
        `  (`,
        `    sleep "$bound" &`,
        `    spid=$!`,
        `    trap 'kill "$spid" 2>/dev/null; exit 0' TERM INT`,
        `    wait "$spid" 2>/dev/null`,
        `    if kill -0 "$cpid" 2>/dev/null; then`,
        `      : > "$flag"`,
        `      kill -TERM "$cpid" 2>/dev/null`,
        `      sleep 1 &`,
        `      kpid=$!`,
        `      trap 'kill "$kpid" 2>/dev/null; exit 0' TERM INT`,
        `      wait "$kpid" 2>/dev/null`,
        `      kill -KILL "$cpid" 2>/dev/null`,
        `    fi`,
        `  ) >/dev/null 2>&1 &`,
        `  wpid=$!`,
        `  wait "$cpid"`,
        `  ec=$?`,
        `  kill -TERM "$wpid" 2>/dev/null`,
        `  wait "$wpid" 2>/dev/null`,
        `  if [ -e "$flag" ]; then rm -f "$flag"; return 124; fi`,
        `  return "$ec"`,
        `}`,
        `if command -v timeout >/dev/null 2>&1; then TIMEOUT_RUNNER=timeout; elif command -v gtimeout >/dev/null 2>&1; then TIMEOUT_RUNNER=gtimeout; else TIMEOUT_RUNNER=bash-fallback; fi`,
        // Not a login shell: a profile that writes to stdout would land in the summary as noise.
        `OUT=$(run_with_timeout 900 bash -c '${safeQuote(command)}' 2>&1); CODE=$?`,
        `printf 'CHECK:%s:%s:%s:%s\\n' "$SHA" "$CODE" "\${DIRTY:+dirty}" "$TIMEOUT_RUNNER"`,
        `printf '%s\\n' "$OUT" | tail -6`,
      ].join("\n");
      let text: string;
      try {
        const outcome = await ctx.executeTool("bash", { command: script });
        // A host without the bash tool answers with an error result rather than throwing, so the
        // check never ran and must not be reported as one that ran and printed nothing.
        if (outcome?.isError)
          return textResult(
            `Check did not run: ${toolText(outcome) || "bash is unavailable in this session"}. Nothing recorded.`,
            { taskId: params.taskId },
          );
        text = toolText(outcome);
      } catch (error: any) {
        return textResult(`Check did not run: ${error?.message ?? "bash failed"}. Nothing recorded.`, {
          taskId: params.taskId,
        });
      }
      const lines = text.split("\n").map((line) => line.trim());
      let marker = -1;
      let parsed: RegExpExecArray | null = null;
      for (let i = 0; i < lines.length; i += 1) {
        const m = /^CHECK:([^:]*):(-?\d+):(dirty)?(?::([A-Za-z0-9_-]*))?$/.exec(lines[i]);
        if (m) {
          marker = i;
          parsed = m;
          break;
        }
      }
      if (!parsed || !parsed[2])
        return textResult(
          `Check ran but printed no valid CHECK line, so nothing was recorded. Last output:\n${text.slice(-300) || "(no output)"}`,
          { taskId: params.taskId },
        );
      const commit = parsed[1] || "no-commit";
      const canonicalCommit =
        commit !== "no-commit" && !/^[0-9a-f]{40}$/i.test(commit)
          ? (await resolveCommit(ctx, commit, task)) ?? commit
          : commit;
      const parsedCode = /^-?\d+$/.test(parsed[2]) ? Number(parsed[2]) : NaN;
      const exitCode = Number.isFinite(parsedCode) ? parsedCode : -1;
      const dirty = parsed[3] === "dirty";
      const timeoutRunner = parsed[4] || "";
      const run: CheckRun = {
        command,
        cwd,
        commit: canonicalCommit,
        exitCode,
        ok: exitCode === 0 && !dirty,
        at: new Date().toISOString(),
        summary: lines.slice(marker + 1).join("\n").trim().slice(0, 300),
      };
      await updateTask(ctx.cwd, params.taskId, (t) => { t.check = run; });
      const runnerNote = timeoutRunner ? `, timeout via ${timeoutRunner} (900s)` : "";
      return textResult(
        `Check ${run.ok ? "passed" : "failed"} for "${params.taskId}": "${command}" in ${cwd} on ${canonicalCommit}, exit ${exitCode}, tree ${dirty ? "dirty" : "clean"}${runnerNote}.${run.summary ? `\n${run.summary}` : ""}`,
        { taskId: params.taskId, check: run, ...(timeoutRunner ? { timeoutRunner } : {}) },
      );
    },
  }));

  pi.registerTool(durableTool({
    name: "recordReview",
    label: "Record cold review",
    description:
      "Record a cold review verdict for a task on an exact commit. The boolean ok is required: approval needs ok: true plus separate standards and spec axis verdicts, each with findings/evidence; a single combined ok without axes is refused, and an omitted ok is refused rather than derived. A verdict without axes can only be a rejection. The verdict must come from a fresh reviewer session distinct from the session that authored the commit.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Factory task id" }),
      commit: Type.String({ minLength: 1, description: "Exact commit reviewed" }),
      ok: Type.Boolean({
        description:
          "Required combined VERDICT (pass true only when VERDICT is PASS, Verify included). Approval also requires both axes to pass; false rejects, including a bare rejection without axes, and an omitted ok is refused",
      }),
      reviewerSessionId: Type.Optional(
        Type.String({ minLength: 1, description: "Child run/session id of the fresh reviewer context taken from the subagent dispatch result (defaults to caller session id)" }),
      ),
      standards: Type.Optional(
        reviewAxisSchema("Standards axis: does the diff follow this repo's documented standards (commit protocol, no dead code, tests for behaviour, named shapes, no workaround-rationalizing comments)"),
      ),
      spec: Type.Optional(
        reviewAxisSchema("Spec axis: does the diff satisfy the task as written, including missing requirements, scope creep, and invalidated docs"),
      ),
      summary: Type.Optional(Type.String({ description: "Optional extra summary appended after the separate axis sections" })),
    }),
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const task = await readTask(ctx.cwd, params.taskId);
      if (!task) return textResult(`Unknown task "${params.taskId}".`, { taskId: params.taskId });
      if (task.status === "paused" || task.status === "abandoned")
        return textResult(`Refused: task "${params.taskId}" is ${task.status}.`, { taskId: params.taskId });
      if (!COMMIT_RE.test(params.commit))
        return textResult(`Refused: "${params.commit}" is not a git commit (7 to 40 hex characters).`, {
          taskId: params.taskId,
        });
      const canonicalCommit = await resolveCommit(ctx, params.commit, task);
      if (!canonicalCommit)
        return textResult(
          `Refused: commit "${params.commit}" does not exist in this repository. Nothing recorded for "${params.taskId}".`,
          { taskId: params.taskId },
        );
      const reviewerSession =
        (typeof params.reviewerSessionId === "string" && params.reviewerSessionId.trim()) ||
        currentSessionId(ctx);
      if (!reviewerSession)
        return textResult(
          `Refused: cold review requires a reviewerSessionId proving which fresh context reviewed ${canonicalCommit}.`,
          { taskId: params.taskId, commit: canonicalCommit },
        );
      const authorSessions = await resolveAuthorSessions(task, canonicalCommit, ctx);
      if (authorSessions.has(reviewerSession))
        return textResult(
          `Refused: reviewerSessionId "${reviewerSession}" matches the author session for "${params.taskId}" at ${canonicalCommit}. Review must come from a fresh context that did not author the commit.`,
          { taskId: params.taskId, commit: canonicalCommit, reviewerSessionId: reviewerSession },
        );
      const callerSession = currentSessionId(ctx);
      if (authorSessions.size === 0 && callerSession && callerSession === reviewerSession)
        return textResult(
          `Refused: reviewerSessionId "${reviewerSession}" matches the current session with no separate author session recorded for "${params.taskId}" at ${canonicalCommit}. Review must come from a fresh context that did not author the commit.`,
          { taskId: params.taskId, commit: canonicalCommit, reviewerSessionId: reviewerSession },
        );
      const standardsParam = params.standards as { ok?: boolean; findings?: string } | undefined;
      const specParam = params.spec as { ok?: boolean; findings?: string } | undefined;
      const refusalDetails = { taskId: params.taskId, commit: canonicalCommit, reviewerSessionId: reviewerSession };
      if (typeof params.ok !== "boolean")
        return textResult(
          `Refused: recordReview requires an explicit boolean ok; an omitted or non-boolean ok is never treated as approval. Nothing recorded for "${params.taskId}".`,
          refusalDetails,
        );
      if ((standardsParam === undefined) !== (specParam === undefined))
        return textResult(
          `Refused: cold review requires both standards and spec axis verdicts with findings/evidence; provide both or neither. Nothing recorded for "${params.taskId}".`,
          refusalDetails,
        );
      if (standardsParam === undefined && params.ok === true)
        return textResult(
          `Refused: approving cold review requires explicit per-axis verdicts for both standards and spec (with findings/evidence); a single combined approval is not enough. Nothing recorded for "${params.taskId}".`,
          refusalDetails,
        );
      if (
        (standardsParam && !isNonEmptyString(standardsParam.findings)) ||
        (specParam && !isNonEmptyString(specParam.findings))
      )
        return textResult(
          `Refused: cold review requires non-empty findings/evidence for both standards and spec. Nothing recorded for "${params.taskId}".`,
          refusalDetails,
        );
      const standards: ReviewAxis | null = standardsParam
        ? { ok: standardsParam.ok === true, findings: standardsParam.findings.trim() }
        : null;
      const spec: ReviewAxis | null = specParam ? { ok: specParam.ok === true, findings: specParam.findings.trim() } : null;
      // A pass on one axis never approves: both must pass, and an explicit ok:true must accompany them.
      const approved = params.ok === true && standards !== null && spec !== null && standards.ok && spec.ok;
      const configuredCheck = readCheckCommand(ctx.cwd);
      if (approved) {
        if (!configuredCheck.ok)
          return textResult(
            `Refused: ${configuredCheck.error}. Fix ${configPath(ctx.cwd)} before recording an approving review for "${params.taskId}".`,
            { taskId: params.taskId, commit: canonicalCommit, error: configuredCheck.error },
          );
        if (configuredCheck.command) {
          const checkCommit = task.check?.commit ? await canonicaliseStoredCommit(ctx, task.check.commit, task) : null;
          const gap = checkRequirement(task, ctx.cwd, canonicalCommit, checkCommit);
          if (gap)
            return textResult(
              `Refused: ${ctx.cwd} configures check "${configuredCheck.command}" and task "${params.taskId}" has ${gap}. Run runCheck("${params.taskId}") in the tree where ${canonicalCommit} is checked out (runCheck defaults to the recorded lane), then record the review.`,
              { taskId: params.taskId, commit: canonicalCommit },
            );
        }
      }
      const summary =
        standards && spec
          ? formatReviewSummary(standards, spec, params.summary)
          : isNonEmptyString(params.summary)
            ? params.summary.trim().slice(0, REVIEW_SUMMARY_LIMIT)
            : "";
      const review: ReviewVerdict = {
        commit: canonicalCommit,
        ok: approved,
        reviewerSessionId: reviewerSession,
        at: new Date().toISOString(),
        ...(standards && spec ? { standards, spec } : {}),
        ...(summary ? { summary } : {}),
      };
      const axesTag = reviewAxesTag(review);
      await updateTask(
        ctx.cwd,
        params.taskId,
        (t) => {
          t.review = review;
        },
        {
          event: {
            kind: approved ? "review-pass" : "review-fail",
            commit: canonicalCommit,
            note: `${axesTag ? `${axesTag} ` : ""}reviewerSession=${reviewerSession}`,
          },
        },
      );
      const withheld = params.ok === true && standards && spec && !approved ? `\nApproval withheld: ${axesTag}.` : "";
      const axisText = standards && spec ? `\n${formatReviewSummary(standards, spec, params.summary)}` : "";
      return textResult(
        `Recorded cold review for "${params.taskId}" at ${canonicalCommit}: ok=${approved} (reviewer session ${reviewerSession}).${withheld}${axisText}`,
        {
          taskId: params.taskId,
          commit: canonicalCommit,
          ok: approved,
          reviewerSessionId: reviewerSession,
          ...(standards && spec ? { standards, spec } : {}),
        },
      );
    },
  }));

  pi.registerTool(durableTool({
    name: "mergeTask",
    label: "Merge task",
    description:
      "Confirm a task merged. Refuses and changes nothing when the gate fails, or when the approved commit is not on the base branch, so a task cannot be reported merged while git never merged it.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Factory task id" }),
      base: Type.Optional(
        Type.String({ minLength: 1, description: "Base branch the commit must be on. Defaults to the base recorded on the task, then the repo default branch." }),
      ),
    }),
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const task = await readTask(ctx.cwd, params.taskId);
      if (task?.baseBranch && params.base && params.base !== task.baseBranch)
        return textResult(
          `Refused: task "${params.taskId}" is based on "${task.baseBranch}"; mergeTask was asked for "${params.base}". The recorded base cannot change. Next: call mergeTask("${params.taskId}") with no base.`,
          { taskId: params.taskId, ok: false, base: task.baseBranch },
        );
      const gate = await canMerge(params.taskId, task, ctx.cwd, ctx);
      if (!gate.ok || !task) return textResult(gate.reason, { taskId: params.taskId, ok: false });
      const canonicalCommit = gate.commit ?? (await canonicaliseStoredCommit(ctx, task.commit, task)) ?? task.commit;
      const base = params.base ?? task.baseBranch ?? undefined;
      const reached = await commitOnBase(ctx, canonicalCommit, base);
      if (!reached.on)
        return textResult(
          `Refused: ${canonicalCommit} is not on ${reached.base || base || "any base branch"}. Merge it there first, then call mergeTask again. A gate that flips the status without the commit reaching the base branch reports a merge that never happened.`,
          { taskId: params.taskId, ok: false, base: reached.base },
        );
      const mergedBase = reached.base || task.baseBranch || base || "unknown";
      await updateTask(
        ctx.cwd,
        params.taskId,
        (t) => {
          t.status = "merged";
          if (canonicalCommit) t.commit = canonicalCommit;
          t.baseBranch = t.baseBranch ?? (reached.base || null);
        },
        { event: { kind: "merged", commit: canonicalCommit, note: `base=${mergedBase}` }, settle: "merged" },
      );
      return textResult(gate.reason, { taskId: params.taskId, ok: true, base: mergedBase });
    },
  }));

  pi.registerTool(durableTool({
    name: "cleanupTask",
    label: "Clean up task",
    description:
      "Release task resources after merge or abandonment. Removes the git worktree, deletes surviving local and remote lane branches for merged tasks, preserves needed work, and surfaces incomplete cleanup.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Factory task id" }),
      worktree: Type.Optional(Type.String({ minLength: 1, description: "Worktree path to remove" })),
    }),
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const task = await readTask(ctx.cwd, params.taskId);
      const notes: string[] = [];
      const lane = task?.lane ?? null;
      const target = params.worktree ?? lane?.path ?? null;
      // Refuse cleanly when cleanupTask arrives before mergeTask on a commit that already meets
      // the merge gate and has landed on the base branch: removing the worktree while status is
      // still reviewing/running would silently skip deleting the local and remote lane branches
      // and strand them behind. Running mergeTask first (or re-running cleanupTask after it)
      // completes cleanly with nothing lost.
      if (
        task &&
        task.status !== "merged" &&
        task.status !== "abandoned" &&
        task.commit &&
        lane &&
        target === lane.path &&
        hasBashTool(ctx)
      ) {
        const gate = await canMerge(params.taskId, task, ctx.cwd, ctx);
        if (gate.ok) {
          const canonicalCommit = gate.commit ?? task.commit;
          const reached = await commitOnBase(ctx, canonicalCommit, task.baseBranch ?? undefined);
          if (reached.on)
            return textResult(
              `Refused: task "${params.taskId}" is still ${task.status}, but ${canonicalCommit} meets the merge gate and is already on ${reached.base || task.baseBranch || "the base branch"}. Running cleanupTask before mergeTask would leave branch ${lane.branch} behind. Nothing was removed. Next: call mergeTask("${params.taskId}"), then cleanupTask("${params.taskId}").`,
              { taskId: params.taskId, lane: target, removed: false, pendingMerge: true },
            );
        }
      }
      let tip = lane && target === lane.path ? lane.tip : null;
      let wasPresent = false;
      let removal = "";
      let removed = false;
      type ResourceStatus = "deleted" | "already-absent" | "preserved" | "skipped" | "not-applicable" | "failed";
      const resources: {
        worktree: { status: ResourceStatus; detail?: string };
        registration: { status: ResourceStatus; detail?: string };
        localBranch: { status: ResourceStatus; detail?: string };
        remoteBranch: { status: ResourceStatus; detail?: string };
        trackingRef: { status: ResourceStatus; detail?: string };
      } = {
        worktree: { status: target ? "failed" : "not-applicable" },
        registration: { status: target ? "failed" : "not-applicable" },
        localBranch: { status: "not-applicable" },
        remoteBranch: { status: "not-applicable" },
        trackingRef: { status: "not-applicable" },
      };
      const failures: string[] = [];
      if (target) {
        if (!isWorktreePathSafe(target))
          return textResult(`Refused: invalid worktree path "${target}".`, { taskId: params.taskId });
        wasPresent = fs.existsSync(target);
        if (hasBashTool(ctx)) {
          // The tip is captured before removal: losing it would lose the only pointer to the work.
          // A missing directory falls back to the branch tip, which may be ahead of the ledger.
          if (lane && lane.path === target)
            tip = (wasPresent ? await readLaneTip(ctx, target) : await readBranchTip(ctx, lane.branch)) ?? tip;
          const dir = safeQuote(ctx.cwd);
          const wt = safeQuote(target);
          const outcome = await ctx.executeTool("bash", {
            // Prune after remove so a stale registration for an already-gone path is cleaned too,
            // then check git worktree list --porcelain to prove the registration is actually gone.
            command: [
              `RM_OUT=$(git -C '${dir}' worktree remove --force '${wt}' 2>&1); RM_CODE=$?`,
              `PRUNE_OUT=$(git -C '${dir}' worktree prune 2>&1); PRUNE_CODE=$?`,
              `LIST_OUT=$(git -C '${dir}' worktree list --porcelain 2>&1); LIST_CODE=$?`,
              `REG_PRESENT=0`,
              `if [ "$LIST_CODE" = "0" ]; then`,
              `  if printf '%s\\n' "$LIST_OUT" | grep -Fxq -- "worktree ${wt}"; then REG_PRESENT=1; fi`,
              `fi`,
              `printf 'CLEAN_WT:%s:%s:%s:%s\\n' "$RM_CODE" "$PRUNE_CODE" "$LIST_CODE" "$REG_PRESENT"`,
              `[ -n "$RM_OUT" ] && printf '%s\\n' "$RM_OUT"`,
              `[ -n "$PRUNE_OUT" ] && printf '%s\\n' "$PRUNE_OUT"`,
            ].join("\n"),
          });
          const rawOutcome = toolText(outcome);
          const wtMarker = /^CLEAN_WT:(\d+):(\d+):(\d+):([01])$/m.exec(rawOutcome);
          removal = rawOutcome.replace(/^CLEAN_WT:\d+:\d+:\d+:[01]\r?\n?/m, "").trim();
          notes.push(removal || "worktree removal attempted");
          removed = !fs.existsSync(target);
          if (outcome?.isError === true) {
            resources.worktree = { status: "failed", detail: removal || "bash tool returned error during worktree removal" };
            resources.registration = { status: "failed", detail: "bash tool returned error during worktree prune" };
            failures.push(`worktree(${resources.worktree.detail})`);
          } else {
            resources.worktree = removed
              ? { status: wasPresent ? "deleted" : "already-absent" }
              : { status: "failed", detail: `directory still present at ${target}` };
            if (!removed) failures.push(`worktree(still present at ${target})`);
            if (wtMarker) {
              const pruneCode = Number(wtMarker[2]);
              const listCode = Number(wtMarker[3]);
              const regPresent = wtMarker[4] === "1";
              if (listCode !== 0 || pruneCode !== 0 || regPresent) {
                const detail = regPresent
                  ? `worktree registration for ${target} survived git worktree prune`
                  : pruneCode !== 0
                    ? `git worktree prune exited ${pruneCode}`
                    : `git worktree list exited ${listCode}`;
                resources.registration = { status: "failed", detail };
                failures.push(`registration(${detail})`);
              } else {
                resources.registration = { status: "deleted" };
              }
            } else if (removed) {
              // Non-git test stubs (e.g. laneStub) answer remove without emitting CLEAN_WT.
              resources.registration = { status: "deleted" };
            } else {
              resources.registration = { status: "failed", detail: "worktree removal did not complete" };
            }
          }
          // After a merged task's worktree is gone, delete its local lane branch and any surviving
          // remote lane branch on `origin` (whether the PR was merged by the head without
          // `--delete-branch` or merged externally by a human). Non-merged tasks keep both branches
          // so unmerged work is preserved.
          const isMergedOwnLane = task?.status === "merged" && lane && lane.path === target && lane.branch;
          if (lane && lane.path === target && lane.branch && task && task.status !== "merged") {
            resources.localBranch = { status: "preserved", detail: `task is ${task.status}` };
            resources.remoteBranch = { status: "preserved", detail: `task is ${task.status}` };
            resources.trackingRef = { status: "preserved", detail: `task is ${task.status}` };
          } else if (isMergedOwnLane && (!removed || resources.registration.status === "failed")) {
            resources.localBranch = { status: "skipped", detail: "worktree still present or registered" };
            resources.remoteBranch = { status: "skipped", detail: "worktree still present or registered" };
            resources.trackingRef = { status: "skipped", detail: "worktree still present or registered" };
          } else if (isMergedOwnLane) {
            const br = safeQuote(lane.branch);
            const branchOut = await ctx.executeTool("bash", {
              command: [
                `if git -C '${dir}' show-ref --verify --quiet 'refs/heads/${br}'; then`,
                `  DEL_OUT=$(git -C '${dir}' branch -D '${br}' 2>&1); DEL_CODE=$?`,
                `  if git -C '${dir}' show-ref --verify --quiet 'refs/heads/${br}'; then STILL=1; else STILL=0; fi`,
                `  printf 'CLEAN_LOCAL:%s:%s:%s\\n' "present" "$DEL_CODE" "$STILL"`,
                `  [ -n "$DEL_OUT" ] && printf '%s\\n' "$DEL_OUT"`,
                `else`,
                `  SHOW_ERR=$(git -C '${dir}' rev-parse --git-dir 2>&1); GIT_CODE=$?`,
                `  if [ "$GIT_CODE" = "0" ]; then`,
                `    printf 'CLEAN_LOCAL:absent:0:0\\n'`,
                `  else`,
                `    printf 'CLEAN_LOCAL:error:%s:1\\n' "$GIT_CODE"`,
                `    [ -n "$SHOW_ERR" ] && printf '%s\\n' "$SHOW_ERR"`,
                `  fi`,
                `fi`,
              ].join("\n"),
            });
            const rawBranch = toolText(branchOut);
            const localMarker = /^CLEAN_LOCAL:(present|absent|error):(\d+):([01])$/m.exec(rawBranch);
            const brNote = rawBranch.replace(/^CLEAN_LOCAL:(?:present|absent|error):\d+:[01]\r?\n?/m, "").trim();
            if (brNote) notes.push(brNote);
            if (branchOut?.isError === true) {
              const detail = brNote || `bash tool returned error deleting local branch ${lane.branch}`;
              resources.localBranch = { status: "failed", detail };
              failures.push(`local-branch(${detail})`);
            } else if (!localMarker) {
              const detail = `could not verify local branch ${lane.branch} deletion (no status marker)`;
              resources.localBranch = { status: "failed", detail };
              failures.push(`local-branch(${detail})`);
            } else {
              const kind = localMarker[1];
              const delCode = Number(localMarker[2]);
              const stillPresent = localMarker[3] === "1";
              if (kind === "absent") {
                resources.localBranch = { status: "already-absent" };
              } else if (kind === "present" && delCode === 0 && !stillPresent) {
                resources.localBranch = { status: "deleted" };
              } else {
                const detail = brNote
                  ? `local branch ${lane.branch} could not be deleted: ${brNote.replace(/\s+/g, " ")}`
                  : `local branch ${lane.branch} still exists (exit ${delCode})`;
                resources.localBranch = { status: "failed", detail };
                failures.push(`local-branch(${detail})`);
              }
            }
            const remoteOut = await ctx.executeTool("bash", {
              command: [
                `if git -C '${dir}' remote get-url origin >/dev/null 2>&1; then`,
                `  LS_OUT=$(git -C '${dir}' ls-remote --exit-code --heads origin 'refs/heads/${br}' 2>&1); LS_CODE=$?`,
                `  if [ "$LS_CODE" = "0" ]; then`,
                `    DEL_OUT=$(git -C '${dir}' push origin --delete 'refs/heads/${br}' 2>&1); DEL_CODE=$?`,
                `    if [ "$DEL_CODE" = "0" ]; then`,
                `      VER_OUT=$(git -C '${dir}' ls-remote --exit-code --heads origin 'refs/heads/${br}' 2>&1); VER_CODE=$?`,
                `      if [ "$VER_CODE" = "2" ]; then`,
                `        printf 'Deleted remote branch origin/${br}.\\n'`,
                `        if git -C '${dir}' show-ref --verify --quiet 'refs/remotes/origin/${br}'; then`,
                `          if git -C '${dir}' update-ref -d 'refs/remotes/origin/${br}' 2>&1; then`,
                `            printf 'CLEAN_REMOTE:deleted:pruned\\n'`,
                `          else`,
                `            printf 'CLEAN_REMOTE:deleted:prune-failed\\n'`,
                `          fi`,
                `        else`,
                `          printf 'CLEAN_REMOTE:deleted:already-absent\\n'`,
                `        fi`,
                `      else`,
                `        printf 'Remote branch origin/${br} delete verification failed (ls-remote exit %s): %s\\n' "$VER_CODE" "$(printf '%s' "$VER_OUT" | tr '\\n' ' ' | sed 's/  */ /g')"`,
                `        printf 'CLEAN_REMOTE:failed:skipped\\n'`,
                `      fi`,
                `    else`,
                `      printf 'Remote branch origin/${br} could not be deleted: %s\\n' "$(printf '%s' "$DEL_OUT" | tr '\\n' ' ' | sed 's/  */ /g')"`,
                `      printf 'CLEAN_REMOTE:failed:skipped\\n'`,
                `    fi`,
                `  elif [ "$LS_CODE" = "2" ]; then`,
                `    if git -C '${dir}' show-ref --verify --quiet 'refs/remotes/origin/${br}'; then`,
                `      if git -C '${dir}' update-ref -d 'refs/remotes/origin/${br}' 2>&1; then`,
                `        printf 'CLEAN_REMOTE:already-absent:pruned\\n'`,
                `      else`,
                `        printf 'CLEAN_REMOTE:already-absent:prune-failed\\n'`,
                `      fi`,
                `    else`,
                `      printf 'CLEAN_REMOTE:already-absent:already-absent\\n'`,
                `    fi`,
                `  else`,
                `    printf 'Remote branch origin/${br} check failed (exit %s): %s\\n' "$LS_CODE" "$(printf '%s' "$LS_OUT" | tr '\\n' ' ' | sed 's/  */ /g')"`,
                `    printf 'CLEAN_REMOTE:failed:skipped\\n'`,
                `  fi`,
                `else`,
                `  printf 'CLEAN_REMOTE:no-origin:not-applicable\\n'`,
                `fi`,
              ].join("\n"),
            });
            const rawRemote = toolText(remoteOut);
            const remoteMarker = /^CLEAN_REMOTE:(deleted|already-absent|no-origin|failed):(pruned|already-absent|prune-failed|skipped|not-applicable)$/m.exec(
              rawRemote,
            );
            const remoteNote = rawRemote
              .replace(
                /^CLEAN_REMOTE:(?:deleted|already-absent|no-origin|failed):(?:pruned|already-absent|prune-failed|skipped|not-applicable)\r?\n?/m,
                "",
              )
              .trim();
            if (remoteNote) notes.push(remoteNote);
            if (remoteOut?.isError === true) {
              const detail = remoteNote || `bash tool returned error checking/deleting remote branch origin/${lane.branch}`;
              resources.remoteBranch = { status: "failed", detail };
              resources.trackingRef = { status: "skipped", detail: "remote cleanup errored" };
              failures.push(`remote-branch(${detail})`);
            } else if (!remoteMarker) {
              const detail = `ambiguous remote cleanup result for origin/${lane.branch} (no status marker)`;
              resources.remoteBranch = { status: "failed", detail };
              resources.trackingRef = { status: "skipped", detail };
              failures.push(`remote-branch(${detail})`);
            } else {
              const rState = remoteMarker[1];
              const tState = remoteMarker[2];
              if (rState === "deleted") {
                resources.remoteBranch = { status: "deleted" };
              } else if (rState === "already-absent") {
                resources.remoteBranch = { status: "already-absent" };
              } else if (rState === "no-origin") {
                resources.remoteBranch = { status: "not-applicable", detail: "no origin remote" };
              } else {
                const detail = remoteNote || `remote branch origin/${lane.branch} could not be verified or deleted`;
                resources.remoteBranch = { status: "failed", detail };
                failures.push(`remote-branch(${detail})`);
              }
              if (tState === "pruned") {
                resources.trackingRef = { status: "deleted" };
              } else if (tState === "already-absent") {
                resources.trackingRef = { status: "already-absent" };
              } else if (tState === "not-applicable") {
                resources.trackingRef = { status: "not-applicable" };
              } else if (tState === "skipped") {
                resources.trackingRef = { status: "skipped" };
              } else {
                const detail = `stale tracking ref refs/remotes/origin/${lane.branch} could not be pruned`;
                resources.trackingRef = { status: "failed", detail };
                failures.push(`tracking-ref(${detail})`);
              }
            }
          }
        } else {
          notes.push(`Remove worktree manually: git worktree remove --force '${safeQuote(target)}'`);
          removed = !fs.existsSync(target);
          resources.worktree = removed
            ? { status: "already-absent" }
            : { status: "failed", detail: `no bash tool; directory still present at ${target}` };
          resources.registration = { status: "failed", detail: "no bash tool to prune worktree registration" };
          failures.push("no-bash(cannot verify worktree registration or delete branches)");
          if (task?.status === "merged" && lane && lane.path === target && lane.branch) {
            resources.localBranch = { status: "failed", detail: "no bash tool to delete local branch" };
            resources.remoteBranch = { status: "failed", detail: "no bash tool to delete remote branch" };
            resources.trackingRef = { status: "failed", detail: "no bash tool to prune tracking ref" };
          }
        }
      } else if (task) {
        notes.push(`No lane recorded for "${params.taskId}"; nothing to remove.`);
      }
      if (task && target && !removed)
        notes.push(
          `Cleanup incomplete for "${params.taskId}": the lane at ${target} is still present after git worktree remove --force.${removal ? ` Output: ${removal.split("\n").slice(-2).join("\n")}` : ""}`,
        );
      else if (task && target && failures.length > 0)
        notes.push(`Cleanup incomplete for "${params.taskId}": ${failures.join("; ")}.`);
      const released = !target || (removed && failures.length === 0);
      const resourceSummary = target
        ? `Resources: worktree=${resources.worktree.status}, registration=${resources.registration.status}, localBranch=${resources.localBranch.status}, remoteBranch=${resources.remoteBranch.status}, trackingRef=${resources.trackingRef.status}.`
        : "";
      if (resourceSummary) notes.push(resourceSummary);
      if (task && task.status !== "merged")
        notes.push(
          released
            ? `Task "${params.taskId}" resources released; it is still ${task.status}. Abandonment is explicit: setStatus(taskId, "abandoned").`
            : `Task "${params.taskId}" resources were not released; it is still ${task.status}. Abandonment is explicit: setStatus(taskId, "abandoned").`,
        );
      else if (task)
        notes.push(
          released
            ? `Task "${params.taskId}" merged. Resources released.`
            : `Task "${params.taskId}" merged. Resources were not released.`,
        );
      else notes.push(`Unknown task "${params.taskId}".`);
      // The ledger keeps the lane record with the truth: removed only once every applicable
      // resource (worktree directory, git worktree registration, and for merged tasks the local
      // branch, origin remote branch, and tracking ref) is verified released; dead (incomplete)
      // whenever any part failed. The recorded lane still points at the path, so a later runCheck
      // refuses instead of silently measuring the scope dir.
      if (task && target) {
        const failureText = failures.length > 0 ? failures.join("; ") : removal.split("\n").slice(-2).join(" ");
        const event = released
          ? {
              kind: "cleanup",
              commit: task.commit,
              note: `lane=${target} tip=${tip ?? "unknown"}${wasPresent ? "" : " already-gone"}`,
            }
          : {
              kind: "cleanup",
              commit: task.commit,
              note: `incomplete lane=${target} tip=${tip ?? "unknown"}: ${failureText.slice(0, 200)}`,
            };
        await updateTask(
          ctx.cwd,
          params.taskId,
          (t) => {
            if (!t.lane || t.lane.path !== target) return;
            t.lane = { ...t.lane, state: released ? "removed" : "dead", tip, at: new Date().toISOString() };
          },
          { event },
        );
      }
      return textResult(notes.join(" "), {
        taskId: params.taskId,
        lane: target,
        removed,
        released,
        incomplete: Boolean(target && !released),
        resources,
        failures,
      });
    },
  }));

  pi.registerTool(durableTool({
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
      const task = await readTask(ctx.cwd, params.taskId);
      if (!task) return textResult(`Unknown task "${params.taskId}".`, { taskId: params.taskId });
      if (task.status === "paused" || task.status === "abandoned")
        return textResult(`Refused: task "${params.taskId}" is ${task.status}.`, { taskId: params.taskId });
      if (params.format === "choice" && !(params.options ?? []).length)
        return textResult(`Refused: format "choice" needs options. Resend with options listed.`, {
          taskId: params.taskId,
        });
      const human = humanState(ctx.cwd);
      if (params.answer === undefined) {
        const prior = human[params.taskId];
        const req: HumanRequest = {
          question: params.question,
          context: params.context,
          urgency: params.urgency,
          format: params.format,
          options: params.options ?? [],
          attempts: prior && prior.question === params.question ? prior.attempts : 0,
        };
        human[params.taskId] = req;
        await updateTask(ctx.cwd, params.taskId, (t) => {
          t.blocker = {
            what: params.question,
            why: params.context,
            needed: params.question,
            next: `Unblocks when the human answers (${params.format}).`,
          };
        });
        return textResult(`Human input requested for "${params.taskId}": ${humanPrompt(req)}`, {
          taskId: params.taskId,
          format: params.format,
        });
      }
      const req = human[params.taskId];
      if (!req)
        return textResult(`No pending human request for "${params.taskId}". Call without answer first.`, {
          taskId: params.taskId,
        });
      const err = checkHumanAnswer(req, params.answer);
      if (!err) {
        delete human[params.taskId];
        await updateTask(ctx.cwd, params.taskId, (t) => { t.blocker = null; });
        return textResult(`Human answered for "${params.taskId}": ${params.answer.trim()}`, {
          taskId: params.taskId,
        });
      }
      req.attempts += 1;
      if (req.attempts >= MAX_HUMAN_RETRIES) {
        const blocker = {
          what: req.question,
          why: req.context,
          needed: req.question,
          next: `Human answers were malformed ${req.attempts} times. Escalated: decide without them or pause the task.`,
        };
        await updateTask(ctx.cwd, params.taskId, (t) => { t.blocker = blocker; });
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
  }));

  pi.registerTool(durableTool({
    name: "doneForNow",
    label: "Park task for now",
    description: "Park a task with a summary of what is done and what is next. Resume with setStatus running.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Factory task id" }),
      summary: Type.String({ minLength: 1, description: "What is done and what is next" }),
    }),
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const task = await readTask(ctx.cwd, params.taskId);
      if (!task) return textResult(`Unknown task "${params.taskId}".`, { taskId: params.taskId });
      const result = await updateTask(
        ctx.cwd,
        params.taskId,
        (t) => { t.status = "paused"; },
        { event: { kind: "paused", commit: task.commit } },
      );
      return textResult(
        `Task "${params.taskId}" parked at event-${result.eventCount}. Summary: ${params.summary} Resume: setStatus running, then continue at the next step.`,
        { taskId: params.taskId, status: "paused" },
      );
    },
  }));

  pi.registerCommand("factory", {
    description: "Toggle factory mode (on | off | status | tasks). Every message then runs through the head.",
    handler: async (args: any, ctx: any) => {
      const cmd = args.trim().toLowerCase();
      if (cmd === "status") {
        // Prove the durable SQLite store actually opens: `/factory status` is the install check,
        // so returning 0 while pi-durable is missing or broken would hide a broken install.
        try {
          await runInScope(ctx.cwd, () => readLedger(ctx.cwd));
        } catch (error) {
          const message = storeFailure(error);
          if (message === null) throw error;
          failCommand(ctx, message);
          return;
        }
        emit(ctx, `Factory mode ${modeOn ? "on" : "off"} for ${ctx.cwd}. Durable store: ${storePath(ctx.cwd)}.`);
        return;
      }
      if (!factoryExists(ctx.cwd)) {
        emit(ctx, NO_FACTORY);
        return;
      }
      if (cmd === "tasks") {
        // Read-only: wait for any in-flight same-scope tool mutation to settle, then read a
        // committed snapshot so `/factory tasks` never sees stale mid-turn state and writes nothing.
        let ledger: LedgerSnapshot;
        try {
          ledger = await runInScope(ctx.cwd, () => readLedger(ctx.cwd));
        } catch (error) {
          const message = storeFailure(error);
          if (message === null) throw error;
          emit(ctx, message);
          return;
        }
        const tasks = ledger.tasks;
        const ids = Object.keys(tasks);
        if (!ids.length) {
          emit(ctx, `No factory tasks yet. Durable store: ${storePath(ctx.cwd)}.`);
          return;
        }
        for (const id of ids) {
          const t = tasks[id];
          // Lane activity is listed, so a leaked worktree cannot hide behind a task line.
          let lane = "";
          if (t.lane) {
            // The record's state is listed, and a live record whose directory vanished is called
            // missing: a leaked or externally removed worktree cannot hide behind a task line.
            if (t.lane.state === "removed") lane = `, lane removed at ${t.lane.path}`;
            else if (t.lane.state === "dead") lane = `, lane dead at ${t.lane.path}`;
            else {
              let present = false;
              try {
                present = fs.statSync(t.lane.path).isDirectory();
              } catch {
                present = false;
              }
              lane = present ? `, lane present at ${t.lane.path}` : `, lane missing at ${t.lane.path}`;
            }
          }
          const base = t.baseBranch ? `, base ${t.baseBranch}` : "";
          const axesTag = t.review ? reviewAxesTag(t.review, ", ") : "";
          const reviewTag = t.review
            ? `, review ${t.review.ok ? "ok" : "fail"}@${t.review.commit.slice(0, 7)} (${axesTag ? `${axesTag}, ` : ""}${t.review.reviewerSessionId})`
            : "";
          emit(
            ctx,
            `${id}: ${t.status}, ${t.size ?? "no verdict"}, ${t.commit ? t.commit.slice(0, 7) : "no commit"}${reviewTag}, ${
              t.status === "merged" || t.status === "abandoned"
                ? "closed"
                : `missing: ${(await missingRequirements(id, t, ctx.cwd, ctx)).join(", ") || "none"}`
            }${lane}${base}`,
          );
        }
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
    description: "Create or update the factory in this directory (pass --allow-missing-identity to install hooks without git identity)",
    handler: async (args: any, ctx: any) => {
      const subagentAvailable = detectSubagentTool(pi);
      const tokens = typeof args === "string" ? args.trim().split(/\s+/).filter(Boolean) : [];
      const allowMissingIdentity = tokens.includes("--allow-missing-identity");
      if (factoryExists(ctx.cwd)) {
        await updateFactory(ctx, { subagentAvailable, allowMissingIdentity });
        return;
      }
      await createFactory(ctx, { setMode, sendMessage: pi.sendMessage, subagentAvailable, allowMissingIdentity });
    },
  });
}

/**
 * The rule that already ignores `.pi/`, across the tracked `.gitignore`, the shared
 * `.git/info/exclude`, and any global excludes file; `check-ignore` works before `.pi/` exists.
 * Returns the matching source (absolute when possible) or null when no rule matches.
 * @param {string} toplevel @returns {string | null}
 */
function ignoredByRule(toplevel: string): string | null {
  let out: string;
  try {
    out = execFileSync("git", ["-C", toplevel, "check-ignore", "-v", "--", ".pi/"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return null; // exit 1 (not ignored) or a git error: no matching rule to report
  }
  const rule = (out.split(/\r?\n/)[0] ?? "").split("\t")[0] ?? "";
  const m = /^(.*?):(\d+):(.*)$/.exec(rule);
  if (!m) return null;
  const source = path.isAbsolute(m[1]) ? m[1] : path.resolve(toplevel, m[1]);
  return `${source}:${m[2]}:${m[3]}`;
}

/**
 * The shared gitdir's exclude file, before or inside a linked worktree. Older git versions
 * return a path relative to scopeDir, so relative output is resolved there.
 * @param {string} scopeDir @returns {string}
 */
function gitExcludePath(scopeDir: string): string {
  const out = execFileSync("git", ["-C", scopeDir, "rev-parse", "--git-path", "info/exclude"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  return path.isAbsolute(out) ? out : path.resolve(scopeDir, out);
}

/**
 * Ensure `.pi/` is ignored for the target git repository via `.git/info/exclude` (shared with
 * linked worktrees), so factory state (config, durable sqlite ledger, plans, worktrees,
 * verification skills, evidence) cannot be accidentally committed via `git add -A` while the
 * tracked `.gitignore` and the working tree stay clean. When git already ignores `.pi/` through
 * any rule (tracked `.gitignore`, exclude file, global excludes), nothing is written.
 * @param {string} scopeDir @returns {GitignoreOutcome}
 */
function ensurePiGitignored(scopeDir: string): GitignoreOutcome {
  let toplevel: string;
  try {
    toplevel = execFileSync("git", ["-C", scopeDir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return { status: "skipped", reason: "not a git repo" };
  }
  const existingRule = ignoredByRule(toplevel);
  if (existingRule) return { status: "present", reason: existingRule };
  let excludePath: string;
  try {
    excludePath = gitExcludePath(scopeDir);
  } catch (e: any) {
    return { status: "skipped", reason: `cannot resolve .git/info/exclude (${e?.message ?? "git error"})` };
  }
  let existing = "";
  try {
    existing = fs.readFileSync(excludePath, "utf8");
  } catch (e: any) {
    if (e?.code !== "ENOENT") return { status: "skipped", reason: `unreadable .git/info/exclude (${e?.message ?? "error"})` };
  }
  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  if (lines.some((line) => line === ".pi" || line === ".pi/" || line === "/.pi" || line === "/.pi/")) {
    return { status: "present", reason: excludePath };
  }
  const sep = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  try {
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    fs.writeFileSync(excludePath, `${existing}${sep}.pi/\n`);
  } catch (e: any) {
    return { status: "skipped", reason: `cannot write ${excludePath} (${e?.message ?? "error"})` };
  }
  return { status: "added", reason: excludePath };
}

/**
 * Fresh setup: inspect, propose, ask only what matters, then record identity, flow, check,
 * commit scopes, hooks, gitignore, and the range-check wiring in one config. Ends with task
 * zero and mode on, exactly as before; the added wiring rides on the same flow. Mode and
 * session messaging are session-scoped closures, so the handler passes them in.
 * @param {any} ctx
 * @param {{ setMode: (on: boolean, ctx: any) => void, sendMessage: (msg: any, opts: any) => void, subagentAvailable: boolean | null }} deps
 * @returns {Promise<void>}
 */
async function createFactory(
  ctx: any,
  deps: {
    setMode: (on: boolean, ctx: any) => void;
    sendMessage: (msg: any, opts: any) => void;
    subagentAvailable?: boolean | null;
    allowMissingIdentity?: boolean;
  },
): Promise<void> {
  if (deps.subagentAvailable === false) {
    emit(ctx, `Prerequisite check failed: ${subagentMissingMessage()}`);
    emit(ctx, "Setup did not write .pi/factory.json. Install pi-subagents first, restart Pi, then re-run /setup-factory.");
    return;
  }
  const scopeDir = ctx.cwd;
  const identity = recordedIdentity(scopeDir);
  if (!identity && isGitRepo(scopeDir) && !deps.allowMissingIdentity) {
    failCommand(
      ctx,
      'Setup refused: no git identity is configured (user.name / user.email), and installing hooks without a recorded identity makes the next commit fail. Run git config user.name "..." and git config user.email "..." (local or global), then re-run /setup-factory (or pass --allow-missing-identity to proceed anyway).',
    );
    return;
  }
  const facts = inspectRepo(scopeDir);
  const proposal = proposeFlow(facts);
  emit(ctx, flowText(facts, proposal));
  if (identity) {
    emit(ctx, `Identity: ${identity.name} <${identity.email}>`);
  } else {
    emit(
      ctx,
      'No identity recorded: set git config user.name "..." and git config user.email "..." (local or global), then re-run /setup-factory to record it.',
    );
  }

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

  const hooks = wireHooks(scopeDir);
  if (hooks.status === "unchanged") emit(ctx, `Hooks: core.hooksPath ${hooks.reason} (unchanged)`);
  else if (hooks.status === "installed") emit(ctx, `Hooks: installed core.hooksPath ${hooks.reason}`);
  else emit(ctx, `Hooks: skipped (${hooks.reason})`);

  const ignore = ensurePiGitignored(scopeDir);
  if (ignore.status === "added") emit(ctx, `Gitignore: added .pi/ to ${ignore.reason}`);
  else if (ignore.status === "present") emit(ctx, `Gitignore: .pi/ already ignored in ${ignore.reason} (unchanged)`);
  else emit(ctx, `Gitignore: skipped (${ignore.reason})`);

  const scopeOffer = await proposeCommitScopes(ctx, scopeDir);
  if (scopeOffer.scopes && scopeOffer.source === "observed")
    emit(ctx, `Commit scopes: recorded the observed set ${scopeOffer.scopes.join(", ")} (counts: ${scopeOffer.counts}). Edit commitScopes in .pi/factory.json to change them.`);
  else if (scopeOffer.scopes && scopeOffer.source === "bootstrapped")
    emit(ctx, `Commit scopes: none observed in history; bootstrapped starter set ${scopeOffer.scopes.join(", ")}. Commits must match type(scope): summary with scope in [${scopeOffer.scopes.join(", ")}]. Edit commitScopes in .pi/factory.json anytime.`);
  else if (scopeOffer.counts)
    emit(ctx, `Commit scopes: observed ${scopeOffer.counts} but declined; the guard default (${DEFAULT_SCOPE_LIST}) applies.`);
  else emit(ctx, `Commit scopes: declined; the guard default (${DEFAULT_SCOPE_LIST}) applies. Edit commitScopes in .pi/factory.json to set project scopes.`);

  let checkCommand = facts.check;
  let rangeWiring: RangeWiring | null = null;
  if (facts.check) {
    rangeWiring = wireRangeCheck(scopeDir, facts.check);
    checkCommand = rangeWiring.command;
  }

  fs.mkdirSync(path.join(scopeDir, ".pi"), { recursive: true });
  const optional = roles.filter((role) => !proposal.core.includes(role));
  const config = {
    scopeDir,
    createdAt: new Date().toISOString(),
    agents: ["head", ...roles],
    flow: { roles, optional, agreedAt: new Date().toISOString() },
    ...(checkCommand ? { check: { command: checkCommand } } : {}),
    ...(identity ? { identity } : {}),
    ...(scopeOffer.scopes ? { commitScopes: scopeOffer.scopes } : {}),
  };
  fs.writeFileSync(configPath(scopeDir), `${JSON.stringify(config, null, 2)}\n`);
  emit(ctx, `Factory created. Scope: ${scopeDir}. Flow: ${roles.join(", ")}.`);
  emit(
    ctx,
    facts.check
      ? `Check recorded: ${facts.check}. The merge gate now requires a passing runCheck at the reviewed commit.`
      : `No check found (no scripts/prove.sh, no package.json test script), so the merge gate rests on the cold review verdict.`,
  );
  if (facts.check && rangeWiring) {
    if (rangeWiring.action === "appended" || rangeWiring.action === "replaced")
      emit(ctx, `Range check: ${rangeWiring.action} ${rangeWiring.note}`);
    else if (rangeWiring.action === "unchanged") emit(ctx, "Range check: already wired (unchanged)");
    else
      emit(ctx, `Range check: this check is not an editable shell script owned by this repo; wire it by appending: ${rangeWiring.note}`);
  } else if (!facts.check) {
    emit(ctx, `Range check: none wired (no check configured); one line covers it when a check lands: ${rangeWiringLine()}`);
  }
  const skillsDir = path.join(scopeDir, ".pi", "skills");
  const brief = [
    `Task zero for the new factory at ${scopeDir}.`,
    `Generate the project verification skill before anything else. Follow the create-verification skill exactly and interview the repo, not the user:`,
    `write ${skillsDir}/verify-<app>/SKILL.md with Launch, Doctor, Drive, Evidence, and Cleanup, plus features/ for the top 3 to 5 features (note in SKILL.md that skill-relative paths like features/*.md resolve against the skill directory, i.e. the parent of SKILL.md, never against a task lane).`,
    `Then run those instructions once on one feature end to end and confirm the evidence still exists after cleanup. Never-executed counts as draft.`,
    `Prefer a harness the repo already has: Playwright, Cypress, a PTY helper, or curl. Do not add a verification framework.`,
    `Report the skill path and the proof you ran. Builders stay refused until ${skillsDir}/verify-*/SKILL.md exists.`,
  ].join(" ");
  // No session replacement: the brief rides in the injected section until a verify skill exists.
  const zeroPath = path.join(scopeDir, TASK_ZERO_REL);
  fs.mkdirSync(path.dirname(zeroPath), { recursive: true });
  fs.writeFileSync(zeroPath, `${brief}\n`);
  deps.setMode(true, ctx);
  emit(
    ctx,
    `Task zero underway. The head generates the verification skill at ${skillsDir}/verify-*/SKILL.md before anything else.`,
  );
  // Ask the head to start now without replacing the session, which is what sendUserMessage does.
  // Print mode cannot resolve the entry this turn ends on, so there the marker below is the path:
  // the next message carries the brief in the injected section.
  if (ctx.hasUI) {
    try {
      deps.sendMessage(
        { customType: "factory-task-zero", content: brief, display: true },
        { triggerTurn: true },
      );
    } catch {
      // a host without custom messages still gets the brief from the injected section
    }
  }
}

/**
 * Update an existing factory in place. Never recreates or rewrites flow, check.command,
 * agents, createdAt, subagent, the verification skill, or task zero; repairs identity, hooks,
 * commitScopes, and the range-check wiring where they are missing or stale. A run that changes
 * nothing leaves .pi/factory.json byte-identical and says so.
 * @param {any} ctx
 * @returns {Promise<void>}
 */
async function updateFactory(
  ctx: any,
  deps: { subagentAvailable?: boolean | null; allowMissingIdentity?: boolean } = {},
): Promise<void> {
  const scopeDir = ctx.cwd;
  const configP = configPath(scopeDir);
  let config: any;
  try {
    config = JSON.parse(fs.readFileSync(configP, "utf8"));
  } catch (e: any) {
    emit(ctx, `Factory config at ${configP} is unreadable (${e?.message ?? "parse error"}). Repair it by hand, then re-run /setup-factory.`);
    return;
  }
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    emit(ctx, `Factory config at ${configP} is not a JSON object. Repair it by hand, then re-run /setup-factory.`);
    return;
  }
  const before = fs.readFileSync(configP, "utf8");
  const changed: string[] = [];
  const unchanged: string[] = [];
  const human: string[] = [];
  emit(ctx, `Factory already exists at ${scopeDir}. Updating in place: recorded settings are kept, missing or stale wiring is repaired.`);
  if (deps.subagentAvailable === false) {
    emit(ctx, `Prerequisites: ${subagentMissingMessage()}`);
    human.push(`install pi-subagents (${SUBAGENT_INSTALL_CMD}) and restart Pi before dispatching factory roles.`);
  }

  // Identity: the recorded value wins unless the human confirms a replacement; git config alone
  // never overwrites it silently, and a missing git identity is never invented.
  const recordedName = typeof config?.identity?.name === "string" ? config.identity.name.trim() : "";
  const recordedEmail = typeof config?.identity?.email === "string" ? config.identity.email.trim() : "";
  const recordedComplete = recordedName !== "" && recordedEmail !== "";
  const gitName = gitEffectiveConfigValue(scopeDir, "user.name");
  const gitEmail = gitEffectiveConfigValue(scopeDir, "user.email");
  const gitComplete = gitName !== "" && gitEmail !== "";
  if (recordedComplete) {
    if (gitComplete && (gitName !== recordedName || gitEmail !== recordedEmail)) {
      let replace = false;
      if (ctx.hasUI) {
        const yes = await ctx.ui.confirm(
          `Replace the recorded identity ${recordedName} <${recordedEmail}> with git config ${gitName} <${gitEmail}>?`,
          "The recorded identity is what the commit guard checks every commit against, so a replacement changes what commits must carry.",
        );
        replace = yes === true;
      }
      if (replace) {
        config.identity = { name: gitName, email: gitEmail };
        changed.push("identity");
        emit(ctx, `Identity: ${gitName} <${gitEmail}> (replaced the recorded value after confirmation)`);
      } else {
        unchanged.push("identity");
        emit(ctx, `Identity: ${recordedName} <${recordedEmail}> (unchanged)`);
        human.push(
          `git config identity ${gitName} <${gitEmail}> differs from the recorded identity; the recorded value was kept. Re-run /setup-factory and confirm to replace it, or align git config.`,
        );
      }
    } else {
      unchanged.push("identity");
      emit(ctx, `Identity: ${recordedName} <${recordedEmail}> (unchanged)`);
      if (!gitComplete)
        human.push("no git identity is set (local, global, or system); set it and re-run /setup-factory if the recorded identity should change.");
    }
  } else if (gitComplete) {
    config.identity = { name: gitName, email: gitEmail };
    changed.push("identity");
    emit(ctx, `Identity: ${gitName} <${gitEmail}>`);
  } else {
    if (isGitRepo(scopeDir) && gitConfigValue(scopeDir, "core.hooksPath") !== factoryHooksDir() && !deps.allowMissingIdentity) {
      failCommand(
        ctx,
        'Setup refused: no identity is recorded and git config has none (user.name / user.email), and installing hooks without a recorded identity makes the next commit fail. Run git config user.name "..." and git config user.email "..." (local or global), then re-run /setup-factory (or pass --allow-missing-identity to proceed anyway).',
      );
      return;
    }
    unchanged.push("identity");
    emit(
      ctx,
      'No identity recorded: set git config user.name "..." and git config user.email "..." (local or global), then re-run /setup-factory to record it.',
    );
    human.push("no identity is recorded and git config has none; set both, then re-run /setup-factory.");
  }

  const hooks = wireHooks(scopeDir);
  if (hooks.status === "unchanged") {
    unchanged.push("hooks");
    emit(ctx, `Hooks: core.hooksPath ${hooks.reason} (unchanged)`);
  } else if (hooks.status === "installed") {
    changed.push("hooks");
    emit(ctx, `Hooks: installed core.hooksPath ${hooks.reason}`);
  } else {
    unchanged.push("hooks");
    emit(ctx, `Hooks: skipped (${hooks.reason})`);
  }

  const ignore = ensurePiGitignored(scopeDir);
  if (ignore.status === "added") {
    changed.push("gitignore");
    emit(ctx, `Gitignore: added .pi/ to ${ignore.reason}`);
  } else if (ignore.status === "present") {
    unchanged.push("gitignore");
    emit(ctx, `Gitignore: .pi/ already ignored in ${ignore.reason} (unchanged)`);
  } else {
    unchanged.push("gitignore");
    emit(ctx, `Gitignore: skipped (${ignore.reason})`);
  }

  const recordedScopes = validScopes(config?.commitScopes);
  if (recordedScopes) {
    unchanged.push("commitScopes");
    emit(ctx, `Commit scopes: ${recordedScopes.join(", ")} (unchanged)`);
  } else {
    const observed = observedScopes(scopeDir);
    if (!observed.length) {
      unchanged.push("commitScopes");
      emit(ctx, `Commit scopes: none observed in recent commit subjects; the guard default (${DEFAULT_SCOPE_LIST}) applies. Set commitScopes in .pi/factory.json to define project scopes.`);
    } else {
      const proposal = observed.map((o) => o.scope);
      const counts = observed.map((o) => `${o.scope} ${o.count}`).join(", ");
      let accept = !ctx.hasUI;
      if (ctx.hasUI) {
        const yes = await ctx.ui.confirm(
          "Record the commit scopes observed in recent commit subjects?",
          `Observed: ${counts}. Recording publishes these as this workspace's scope set; unobserved scopes stay rejected.`,
        );
        accept = yes === true;
      }
      if (accept) {
        config.commitScopes = proposal;
        changed.push("commitScopes");
        emit(ctx, `Commit scopes: recorded the observed set ${proposal.join(", ")} (counts: ${counts}).`);
      } else {
        unchanged.push("commitScopes");
        emit(ctx, `Commit scopes: observed ${counts} but declined; the guard default (${DEFAULT_SCOPE_LIST}) applies.`);
        human.push("commitScopes were observed but declined; the guard default applies.");
      }
    }
  }

  const command = typeof config?.check?.command === "string" ? config.check.command.trim() : "";
  if (!command) {
    // A check added after the first setup is detected here, on the same rule fresh create uses.
    // Only a missing command is looked up: a recorded check is never overwritten.
    const detected = inspectRepo(scopeDir).check;
    if (!detected) {
      unchanged.push("check command");
      emit(ctx, `Range check: no check configured, so nothing is wired. One line covers it once a check exists: ${rangeWiringLine()}`);
      human.push(`no check is configured; add one and re-run /setup-factory to wire the range check (${rangeWiringLine()}).`);
    } else {
      const wiring = wireRangeCheck(scopeDir, detected);
      config.check = { ...(config.check ?? {}), command: wiring.command };
      changed.push("check command");
      if (wiring.action === "appended" || wiring.action === "replaced")
        emit(ctx, `Range check: detected ${detected}, ${wiring.action} ${wiring.note}`);
      else if (wiring.action === "unchanged") emit(ctx, `Range check: detected ${detected}; already wired (unchanged)`);
      else {
        emit(ctx, `Range check: detected ${detected}, but this check is not an editable shell script owned by this repo, so it was left alone. Wire it by appending: ${wiring.note}`);
        human.push(`the detected check "${detected}" is not an editable shell script owned by this repo; append the range line by hand: ${wiring.note}`);
      }
    }
  } else {
    const wiring = wireRangeCheck(scopeDir, command);
    if (wiring.action === "appended" || wiring.action === "replaced") {
      config.check = { ...(config.check ?? {}), command: wiring.command };
      changed.push("check command");
      emit(ctx, `Range check: ${wiring.action} ${wiring.note}`);
    } else if (wiring.action === "unchanged") {
      unchanged.push("check command");
      emit(ctx, "Range check: already wired (unchanged)");
    } else {
      unchanged.push("check command");
      emit(ctx, `Range check: this check is not an editable shell script owned by this repo, so it was left alone. Wire it by appending: ${wiring.note}`);
      human.push(`check.command is not an editable shell script owned by this repo; append the range line by hand: ${wiring.note}`);
    }
  }

  const next = `${JSON.stringify(config, null, 2)}\n`;
  if (next !== before) fs.writeFileSync(configP, next);

  emit(ctx, changed.length ? `Changed: ${changed.join(", ")}.` : "Changed: nothing.");
  emit(ctx, unchanged.length ? `Unchanged: ${unchanged.join(", ")}.` : "Unchanged: nothing.");
  emit(ctx, human.length ? `Still needs a human: ${human.join(" ")}` : "Still needs a human: nothing.");
}
