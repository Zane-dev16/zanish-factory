import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  latestCheck,
  latestReview,
  probeStore,
  saveCheck,
  saveReview,
  statePath,
  type CheckRecord,
  type ReviewAxis,
  type ReviewRecord,
} from "./store.ts";

const CONFIG_REL = ".pi/factory.json";
const TASK_ZERO_REL = ".pi/factory/task-zero.md";
const MODE_ENTRY = "factory-mode";
const NO_FACTORY = "No factory found in this directory.\nRun /setup-factory to create one.";
const COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const SCOPE_RE = /^[a-z-]+$/;
const SUBJECT_SCOPE_RE = /^[a-z]+(?:\(([a-z-]+)\))?(!)?: /;
const DEACTIVATING = [/^stop factory$/i, /^factory off$/i, /^exit factory$/i, /^factory stop$/i];
const ACTIVATING = [/^start factory$/i, /^factory on$/i];
const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".py", ".swift", ".go", ".rs", ".rb", ".java", ".kt", ".c", ".cpp", ".cs", ".vue", ".svelte"]);
const SCAN_SKIP = new Set([".git", ".pi", ".agents", "node_modules", "dist", "build", "vendor", "Pods"]);

function packageRoot(): string {
  return fileURLToPath(new URL("..", import.meta.url));
}

function scriptsDir(): string {
  return path.join(packageRoot(), "scripts");
}

function hooksDir(): string {
  return path.join(scriptsDir(), "hooks");
}

function safeQuote(s: string): string {
  return s.replace(/'/g, `'\\''`);
}

function configPath(cwd: string): string {
  return path.join(path.resolve(cwd), CONFIG_REL);
}

function factoryExists(cwd: string): boolean {
  try {
    return fs.statSync(configPath(cwd)).isFile();
  } catch {
    return false;
  }
}

function readConfig(cwd: string): { ok: true; data: Record<string, any> | null } | { ok: false; error: string } {
  const file = configPath(cwd);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") return { ok: true, data: null };
    return { ok: false, error: `unreadable factory config at ${file}: ${error?.message ?? "read failed"}` };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: `unreadable factory config at ${file}: expected a JSON object` };
    }
    return { ok: true, data: parsed };
  } catch (error: any) {
    return { ok: false, error: `unreadable factory config at ${file}: ${error?.message ?? "invalid JSON"}` };
  }
}

function writeConfigIfChanged(cwd: string, config: Record<string, any>): boolean {
  const file = configPath(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = `${JSON.stringify(config, null, 2)}\n`;
  try {
    if (fs.readFileSync(file, "utf8") === next) return false;
  } catch {
    // file does not exist yet
  }
  fs.writeFileSync(file, next);
  return true;
}

function persistedMode(cwd: string): boolean | null {
  const res = readConfig(cwd);
  if (!res.ok || !res.data) return null;
  return res.data.mode === "on" ? true : res.data.mode === "off" ? false : null;
}

function persistMode(cwd: string, on: boolean): void {
  const res = readConfig(cwd);
  if (!res.ok || !res.data) return;
  res.data.mode = on ? "on" : "off";
  writeConfigIfChanged(cwd, res.data);
}

function git(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const proc = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return {
    ok: proc.status === 0,
    stdout: (proc.stdout ?? "").trim(),
    stderr: (proc.stderr ?? "").trim(),
  };
}

function isGitRepo(cwd: string): boolean {
  const res = git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  return res.ok && res.stdout === "true";
}

function gitConfigValue(cwd: string, key: string, localOnly = false): string {
  if (!isGitRepo(cwd)) return "";
  const args = localOnly ? ["config", "--local", key] : ["config", key];
  const res = git(cwd, args);
  return res.ok ? res.stdout : "";
}

function resolveCommit(cwd: string, ref: string): string | null {
  const raw = ref.trim();
  if (!raw || /[\n\r\0]/.test(raw)) return null;
  const res = git(cwd, ["rev-parse", "--verify", "--quiet", `${raw}^{commit}`]);
  return res.ok && res.stdout ? res.stdout : null;
}

function isTreeClean(cwd: string): { clean: boolean; dirtyOutput: string } {
  const status = git(cwd, ["status", "--porcelain", "--untracked-files=normal", "--", ".", ":(exclude).pi"]);
  return { clean: status.ok && status.stdout === "", dirtyOutput: status.stdout };
}

function resolveBaseRef(cwd: string): string {
  const head = git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (head.ok && head.stdout && resolveCommit(cwd, head.stdout)) return head.stdout;
  for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
    if (resolveCommit(cwd, candidate)) return candidate;
  }
  return "";
}

function recordedIdentity(cwd: string): { name: string; email: string } | null {
  const name = gitConfigValue(cwd, "user.name");
  const email = gitConfigValue(cwd, "user.email");
  return name && email ? { name, email } : null;
}

function validScopes(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  return raw.every((s) => typeof s === "string" && SCOPE_RE.test(s)) ? (raw as string[]) : null;
}

function observedScopes(cwd: string, limit = 200): { scope: string; count: number }[] {
  const res = git(cwd, ["log", "-n", String(limit), "--format=%s"]);
  if (!res.ok || !res.stdout) return [];
  const counts = new Map<string, number>();
  for (const subject of res.stdout.split(/\r?\n/)) {
    const m = SUBJECT_SCOPE_RE.exec(subject.trim());
    if (m?.[1]) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([scope, count]) => ({ scope, count }))
    .sort((a, b) => b.count - a.count || a.scope.localeCompare(b.scope));
}

function deriveRepoScope(cwd: string): string {
  let raw = "";
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
    if (typeof pkg?.name === "string" && pkg.name.trim()) raw = pkg.name.trim().replace(/^@[^/]+\//, "");
  } catch {
    // no package.json
  }
  if (!raw) raw = path.basename(path.resolve(cwd));
  const slug = raw.toLowerCase().replace(/[^a-z-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return slug && SCOPE_RE.test(slug) ? slug : "app";
}

function inspectRepo(cwd: string): { files: number; languages: string[]; check: string | null } {
  const counts = new Map<string, number>();
  let files = 0;
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (depth < 1 && !SCAN_SKIP.has(entry.name) && !entry.name.startsWith(".")) walk(path.join(dir, entry.name), depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      files += 1;
      const ext = path.extname(entry.name).toLowerCase();
      if (CODE_EXTS.has(ext)) counts.set(ext, (counts.get(ext) ?? 0) + 1);
    }
  };
  walk(cwd, 0);
  let hasPkgTest = false;
  try {
    const script = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"))?.scripts?.test;
    hasPkgTest = typeof script === "string" && script.trim() !== "";
  } catch {
    // no package.json test script
  }
  const check = fs.existsSync(path.join(cwd, "scripts", "prove.sh"))
    ? "bash scripts/prove.sh"
    : hasPkgTest
      ? "npm test"
      : null;
  const languages = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([ext, n]) => `${ext} ${n}`);
  return { files, languages, check };
}

function wireHooks(cwd: string): { status: "unchanged" | "installed" | "skipped"; detail: string } {
  if (!isGitRepo(cwd)) return { status: "skipped", detail: "not a git repo" };
  const target = hooksDir();
  if (gitConfigValue(cwd, "core.hooksPath", true) === target) return { status: "unchanged", detail: target };
  try {
    execFileSync(path.join(scriptsDir(), "install-hooks.sh"), [cwd], { stdio: ["ignore", "pipe", "pipe"] });
    return { status: "installed", detail: target };
  } catch (error: any) {
    return { status: "skipped", detail: error?.message ?? "hook install failed" };
  }
}

function ensurePiExcluded(cwd: string): { status: "added" | "present" | "skipped"; detail: string } {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.stdout) return { status: "skipped", detail: "not a git repo" };
  const ignored = git(top.stdout, ["check-ignore", "-v", "--", ".pi/"]);
  if (ignored.ok && ignored.stdout) return { status: "present", detail: ignored.stdout.split("\t")[0] };
  const exc = git(cwd, ["rev-parse", "--git-path", "info/exclude"]);
  if (!exc.ok || !exc.stdout) return { status: "skipped", detail: "cannot resolve .git/info/exclude" };
  const excludePath = path.isAbsolute(exc.stdout) ? exc.stdout : path.resolve(cwd, exc.stdout);
  let existing = "";
  try {
    existing = fs.readFileSync(excludePath, "utf8");
  } catch (error: any) {
    if (error?.code !== "ENOENT") return { status: "skipped", detail: `unreadable ${excludePath}` };
  }
  if (existing.split(/\r?\n/).some((line) => [".pi", ".pi/", "/.pi", "/.pi/"].includes(line.trim()))) {
    return { status: "present", detail: excludePath };
  }
  const sep = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  fs.writeFileSync(excludePath, `${existing}${sep}.pi/\n`);
  return { status: "added", detail: excludePath };
}

function rangeWiringLine(): string {
  const script = path.join(scriptsDir(), "check-commits.sh");
  return `bash '${safeQuote(script)}' "$(git rev-parse --show-toplevel)"`;
}

function wireRangeCheck(cwd: string, command: string): { command: string; action: "appended" | "replaced" | "unchanged" | "left" } {
  const line = rangeWiringLine();
  const lines = command.split(/\r?\n/);
  const existing = lines.findIndex((l) => l.includes("check-commits.sh"));
  if (existing >= 0) {
    if (lines[existing] === line) return { command, action: "unchanged" };
    lines[existing] = line;
    return { command: lines.join("\n"), action: "replaced" };
  }
  const m = lines[0]?.match(/^(?:bash|sh)\s+(?:'([^']+)'|"([^"]+)"|(\S+))$/);
  if (!m) return { command, action: "left" };
  const resolved = path.resolve(cwd, m[1] ?? m[2] ?? m[3]);
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.stdout) return { command, action: "left" };
  const toplevel = path.resolve(top.stdout);
  if (resolved !== toplevel && !resolved.startsWith(toplevel + path.sep)) return { command, action: "left" };
  try {
    if (!fs.statSync(resolved).isFile()) return { command, action: "left" };
  } catch {
    return { command, action: "left" };
  }
  lines.push(line);
  return { command: lines.join("\n"), action: "appended" };
}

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

function takeTaskZero(scopeDir: string): string {
  const file = path.join(scopeDir, TASK_ZERO_REL);
  let brief = "";
  try {
    brief = fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
  if (verificationSkillPath(scopeDir)) {
    try {
      fs.rmSync(file);
    } catch {
      // ignore stale cleanup failure
    }
    return "";
  }
  return brief;
}

function detectSubagentSupport(pi: any): boolean | null {
  try {
    const names = new Set<string>();
    if (typeof pi?.getAllTools === "function") {
      for (const tool of pi.getAllTools() ?? []) {
        if (typeof tool?.name === "string") names.add(tool.name);
      }
    }
    if (typeof pi?.getActiveTools === "function") {
      for (const name of pi.getActiveTools() ?? []) {
        if (typeof name === "string") names.add(name);
      }
    }
    if (names.size === 0) return null;
    return names.has("subagent") || names.has("subagents_enable") || names.has("Agent");
  } catch {
    return null;
  }
}

function headBrief(): string {
  try {
    const raw = fs.readFileSync(path.join(packageRoot(), "agents", "head.md"), "utf8");
    return raw.replace(/^---[\s\S]*?---\s*/, "").trim();
  } catch {
    return "";
  }
}

function headSection(scopeDir: string, configRaw: string, taskZero: string): string {
  const root = packageRoot();
  const verifySkill = verificationSkillPath(scopeDir);
  return [
    headBrief(),
    `Factory mode is ON for ${scopeDir}.`,
    `Package root: ${root}`,
    `Role playbooks (pass paths to subagents; do NOT pre-read them yourself): ${path.join(root, "agents")}`,
    `Engineering principles library (pass paths to subagents; do NOT pre-read them yourself): ${path.join(root, "principles")}`,
    `Factory config: ${configRaw.trim()}`,
    verifySkill
      ? `Project verification skill: ${verifySkill} (resolve skill-relative paths like features/*.md against ${path.dirname(verifySkill)}).`
      : `No verification skill exists yet at ${path.join(scopeDir, ".pi", "skills", "verify-*", "SKILL.md")}. Use create-verification to generate and prove one before relying on live verification.`,
    taskZero,
  ]
    .filter((line) => line.trim())
    .join("\n");
}

function currentSessionId(ctx: any): string | null {
  try {
    const id = ctx?.sessionManager?.getSessionId?.() ?? ctx?.sessionManager?.getHeader?.()?.id ?? ctx?.sessionId;
    return typeof id === "string" && id.trim() ? id.trim() : null;
  } catch {
    return null;
  }
}

function emit(ctx: any, text: string): void {
  if (ctx?.hasUI) ctx.ui.notify(text, "info");
  console.log(text);
}

function failCommand(ctx: any, text: string): void {
  if (ctx?.hasUI) ctx.ui.notify(text, "error");
  console.error(text);
  if (!ctx?.hasUI) process.exitCode = 1;
}

function textResult(text: string, details?: unknown) {
  return { content: [{ type: "text" as const, text }], details };
}

function reviewAxisSchema(description: string) {
  return Type.Object(
    {
      ok: Type.Boolean({ description: "Whether this axis passes" }),
      findings: Type.String({ minLength: 1, description: "Concrete evidence or citations (file:line or requirement)" }),
    },
    { description },
  );
}

function isSubagentSession(ctx: any): boolean {
  const sm = ctx?.sessionManager;
  const sessionName = sm?.getSessionName?.();
  if (typeof sessionName === "string" && /#[0-9a-f]{8}$/i.test(sessionName)) return true;
  return ctx?.hasUI === false && Boolean(sm?.getHeader?.()?.parentSession);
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
      // cosmetic indicator only
    }
  };

  const setMode = (on: boolean, ctx: any) => {
    modeOn = on;
    pi.appendEntry(MODE_ENTRY, { mode: on ? "on" : "off" });
    if (ctx?.cwd) persistMode(ctx.cwd, on);
    syncStatus(ctx);
    ctx?.ui?.notify?.(on ? "Factory mode ON." : "Factory mode OFF.", "info");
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

  pi.on("session_start", (_event: any, ctx: any) => restoreMode(ctx));
  pi.on("session_tree", (_event: any, ctx: any) => restoreMode(ctx));

  pi.on("input", (event: any, ctx: any) => {
    if (event?.source === "extension") return;
    const text = String(event?.text ?? "").trim();
    if (!text) return;
    if (modeOn && DEACTIVATING.some((r) => r.test(text))) setMode(false, ctx);
    else if (!modeOn && ctx?.cwd && factoryExists(ctx.cwd) && ACTIVATING.some((r) => r.test(text))) setMode(true, ctx);
  });

  pi.on("before_agent_start", (event: any, ctx: any) => {
    const sections = event?.systemPromptOptions?.sections;
    const activeCtx = ctx ?? lastCtx;
    if (!modeOn || isSubagentSession(activeCtx)) {
      if (sections && typeof sections === "object") delete sections.factory;
      return;
    }
    const cwd = activeCtx?.cwd;
    if (!cwd || !factoryExists(cwd)) return;
    let configRaw: string;
    try {
      configRaw = fs.readFileSync(configPath(cwd), "utf8");
    } catch {
      return;
    }
    const section = headSection(cwd, configRaw, takeTaskZero(cwd));
    if (sections && typeof sections === "object") {
      sections.factory = section;
      return;
    }
    const base = event?.systemPrompt ? `${event.systemPrompt}\n\n` : "";
    return { systemPrompt: `${base}${section}` };
  });

  pi.registerTool({
    name: "runCheck",
    label: "Run repo check",
    description:
      "Run the configured check command from .pi/factory.json on a clean git tree and stamp the exact HEAD SHA in SQLite. Fails fast on dirty trees unless dryRun is true.",
    parameters: Type.Object({
      cwd: Type.Optional(Type.String({ minLength: 1, description: "Directory or worktree to run in (defaults to project root)" })),
      timeoutSeconds: Type.Optional(Type.Number({ minimum: 1, description: "Timeout in seconds (default 900)" })),
      dryRun: Type.Optional(Type.Boolean({ description: "Run check without stamping SQLite or requiring a clean tree" })),
    }),
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const scopeDir = ctx.cwd;
      const cfg = readConfig(scopeDir);
      if (!cfg.ok) return textResult(`Refused: ${cfg.error}.`, { ok: false });
      const command = typeof cfg.data?.check?.command === "string" ? cfg.data.check.command.trim() : "";
      if (!command) {
        return textResult(`No check command configured in ${configPath(scopeDir)}.`, { configured: false });
      }
      const runCwd = params.cwd ? path.resolve(scopeDir, params.cwd) : scopeDir;
      try {
        if (!fs.statSync(runCwd).isDirectory()) return textResult(`Refused: ${runCwd} is not a directory.`, { ok: false });
      } catch {
        return textResult(`Refused: ${runCwd} does not exist.`, { ok: false });
      }
      const sha = resolveCommit(runCwd, "HEAD") ?? "no-commit";
      const { clean, dirtyOutput } = isTreeClean(runCwd);
      const dryRun = params.dryRun === true;
      if (!clean && !dryRun) {
        const preview = dirtyOutput
          .split(/\r?\n/)
          .filter((l) => l.trim())
          .slice(0, 5)
          .join(", ");
        return textResult(
          `Refused: working tree is dirty in ${runCwd} (tree dirty; commit changes first or pass dryRun: true).${preview ? `\nDirty paths: ${preview}` : ""}`,
          { ok: false, clean: false, sha, refused: true },
        );
      }
      const timeoutMs = (typeof params.timeoutSeconds === "number" ? params.timeoutSeconds : 900) * 1000;
      const proc = spawnSync("bash", ["-c", command], { cwd: runCwd, encoding: "utf8", timeout: timeoutMs });
      const timedOut = proc.error && (proc.error as any).code === "ETIMEDOUT";
      const exitCode = timedOut ? 124 : (proc.status ?? -1);
      const output = timedOut
        ? `timed out after ${Math.round(timeoutMs / 1000)}s`
        : `${proc.stdout ?? ""}\n${proc.stderr ?? ""}`.trim();
      const summary = output.split(/\r?\n/).filter((l) => l.trim()).slice(-6).join("\n").slice(0, 400);
      const ok = exitCode === 0 && clean && sha !== "no-commit";
      if (dryRun) {
        return textResult(
          `Dry-run check ${exitCode === 0 ? "PASS" : "FAIL"} at ${sha} (exit ${exitCode}, tree ${clean ? "clean" : "dirty"}, not stamped) in ${runCwd}.${summary ? `\n${summary}` : ""}`,
          { sha, command, cwd: runCwd, exitCode, ok: exitCode === 0, clean, dryRun: true, summary },
        );
      }
      const record: CheckRecord = {
        sha,
        command,
        cwd: runCwd,
        exitCode,
        ok,
        clean,
        summary,
        createdAt: new Date().toISOString(),
      };
      saveCheck(scopeDir, record);
      return textResult(
        `Check ${ok ? "PASS" : "FAIL"} at ${sha} (exit ${exitCode}, tree ${clean ? "clean" : "dirty"}) in ${runCwd}.${summary ? `\n${summary}` : ""}`,
        record,
      );
    },
  });

  pi.registerTool({
    name: "recordReview",
    label: "Record optional cold review",
    description:
      "Optionally record a two-axis (standards + spec, plus optional verify) cold review on a clean exact commit SHA. Only call when you chose to run a reviewer.",
    parameters: Type.Object({
      commit: Type.String({ minLength: 1, description: "Exact commit SHA reviewed" }),
      standards: reviewAxisSchema("Standards axis: no comments, dead code, tests, named shapes, Fowler smells, commit protocol"),
      spec: reviewAxisSchema("Spec axis: requirements coverage, scope creep, stale docs"),
      verify: Type.Optional(reviewAxisSchema("Optional live verification axis via verify-<app>")),
      reviewerSessionId: Type.Optional(Type.String({ minLength: 1, description: "Reviewer subagent run/session id" })),
      summary: Type.Optional(Type.String({ description: "Optional short summary" })),
      cwd: Type.Optional(Type.String({ minLength: 1, description: "Worktree path if commit lives in a worktree" })),
      allowDirty: Type.Optional(Type.Boolean({ description: "Record a non-passing draft review on a dirty tree" })),
    }),
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const scopeDir = ctx.cwd;
      const runCwd = params.cwd ? path.resolve(scopeDir, params.cwd) : scopeDir;
      if (!COMMIT_RE.test(String(params.commit ?? "").trim())) {
        return textResult(`Refused: "${params.commit}" is not a git commit hash.`, { ok: false });
      }
      const sha = resolveCommit(runCwd, params.commit);
      if (!sha) {
        return textResult(`Refused: commit "${params.commit}" does not exist in ${runCwd}.`, { ok: false });
      }
      const stdFindings = String(params.standards?.findings ?? "").trim();
      const specFindings = String(params.spec?.findings ?? "").trim();
      if (!stdFindings || !specFindings) {
        return textResult("Refused: both standards and spec require non-empty findings/evidence.", { ok: false });
      }
      const head = resolveCommit(runCwd, "HEAD");
      const { clean } = isTreeClean(runCwd);
      const allowDirty = params.allowDirty === true;
      const dirtyBlock = !clean && (sha === head || params.verify?.ok === true);
      if (dirtyBlock && !allowDirty) {
        return textResult(
          `Refused: working tree is dirty in ${runCwd}; commit changes before recording an exact-SHA review (or pass allowDirty: true for a non-passing draft review).`,
          { ok: false, clean: false, refused: true },
        );
      }
      const standards: ReviewAxis = { ok: params.standards.ok === true, findings: stdFindings.slice(0, 800) };
      const spec: ReviewAxis = { ok: params.spec.ok === true, findings: specFindings.slice(0, 800) };
      const verify: ReviewAxis | undefined = params.verify
        ? { ok: params.verify.ok === true, findings: String(params.verify.findings ?? "").trim().slice(0, 800) }
        : undefined;
      const ok = standards.ok && spec.ok && (verify ? verify.ok : true) && !dirtyBlock;
      const record: ReviewRecord = {
        sha,
        ok,
        standards,
        spec,
        ...(verify ? { verify } : {}),
        reviewerSessionId: String(params.reviewerSessionId ?? currentSessionId(ctx) ?? "").trim() || undefined,
        summary: typeof params.summary === "string" && params.summary.trim() ? params.summary.trim().slice(0, 400) : undefined,
        createdAt: new Date().toISOString(),
      };
      saveReview(scopeDir, record);
      const axes = `standards=${standards.ok ? "PASS" : "FAIL"} spec=${spec.ok ? "PASS" : "FAIL"}${verify ? ` verify=${verify.ok ? "PASS" : "FAIL"}` : ""}${dirtyBlock ? " tree=DIRTY" : ""}`;
      return textResult(`Recorded review at ${sha}: ${ok ? "PASS" : "FAIL"} (${axes}).`, record);
    },
  });

  pi.registerTool({
    name: "commitStatus",
    label: "Check exact-SHA status",
    description:
      "Report honest exact-SHA status for HEAD: check result, optional review result, staleness after new commits, and commit-guard range status. Never fails just because no reviewer was run.",
    parameters: Type.Object({
      cwd: Type.Optional(Type.String({ minLength: 1, description: "Directory or worktree to inspect (defaults to project root)" })),
    }),
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx: any = null) {
      const scopeDir = ctx.cwd;
      const cfg = readConfig(scopeDir);
      if (!cfg.ok) return textResult(`FAIL: ${cfg.error}`, { ready: false });
      if (!cfg.data) return textResult(NO_FACTORY, { ready: false });

      const runCwd = params.cwd ? path.resolve(scopeDir, params.cwd) : scopeDir;
      const head = resolveCommit(runCwd, "HEAD");
      const checkCmd = typeof cfg.data?.check?.command === "string" ? cfg.data.check.command.trim() : "";
      const lastChk = latestCheck(scopeDir);
      const lastRev = latestReview(scopeDir);
      const failures: string[] = [];

      let checkLine: string;
      if (!checkCmd) {
        checkLine = "no check configured";
      } else if (!lastChk) {
        checkLine = `NOT RUN for HEAD ${head ? head.slice(0, 7) : "none"}`;
        failures.push(checkLine);
      } else if (head && lastChk.sha !== head) {
        checkLine = `STALE (${lastChk.ok ? "PASS" : "FAIL"} at ${lastChk.sha.slice(0, 7)}, HEAD is now ${head.slice(0, 7)})`;
        failures.push(`check is stale (${lastChk.sha.slice(0, 7)} != ${head.slice(0, 7)})`);
      } else if (lastChk.ok) {
        checkLine = `PASS at ${lastChk.sha.slice(0, 7)} (clean tree)`;
      } else {
        checkLine = `FAIL at ${lastChk.sha.slice(0, 7)} (exit ${lastChk.exitCode}, clean=${lastChk.clean})`;
        failures.push(checkLine);
      }

      let reviewLine: string;
      if (!lastRev) {
        reviewLine = "none recorded (optional)";
      } else if (head && lastRev.sha !== head) {
        if (lastRev.ok) {
          reviewLine = `STALE (PASS at ${lastRev.sha.slice(0, 7)}, HEAD is now ${head.slice(0, 7)}; optional for HEAD)`;
        } else if (git(runCwd, ["merge-base", "--is-ancestor", lastRev.sha, head]).ok) {
          reviewLine = `STALE (FAIL at ${lastRev.sha.slice(0, 7)}, ancestor of HEAD ${head.slice(0, 7)})`;
          failures.push(`review failed on ancestor ${lastRev.sha.slice(0, 7)}`);
        } else {
          reviewLine = `STALE (FAIL at ${lastRev.sha.slice(0, 7)}, not on HEAD ${head.slice(0, 7)} lineage)`;
        }
      } else if (lastRev.ok) {
        const axes = `standards=PASS, spec=PASS${lastRev.verify?.ok ? ", verify=PASS" : ""}`;
        reviewLine = `PASS at ${lastRev.sha.slice(0, 7)} (${axes})`;
      } else {
        const failedAxes = [
          !lastRev.standards.ok ? "STANDARDS" : null,
          !lastRev.spec.ok ? "SPEC" : null,
          lastRev.verify && !lastRev.verify.ok ? "VERIFY" : null,
        ].filter(Boolean);
        reviewLine = `FAIL at ${lastRev.sha.slice(0, 7)} on ${failedAxes.join(", ") || "verdict"}`;
        failures.push(reviewLine);
      }

      let commitLine = "not a git repo";
      if (isGitRepo(runCwd)) {
        const guard = path.join(scriptsDir(), "commit-guard.mjs");
        const hooksProc = spawnSync(process.execPath, [guard, "--hooks", runCwd], { encoding: "utf8" });
        if (hooksProc.status !== 0) {
          commitLine = (hooksProc.stdout || hooksProc.stderr).trim();
          failures.push(commitLine);
        } else if (head) {
          const base = resolveBaseRef(runCwd);
          if (!base) {
            commitLine = "hooks ok; no base branch resolved for range check";
          } else {
            const rng = spawnSync(process.execPath, [guard, "--range", `${base}..HEAD`, runCwd], { encoding: "utf8" });
            if (rng.status === 0) {
              commitLine = `hooks ok; ${rng.stdout.trim()}`;
            } else {
              commitLine = (rng.stdout || rng.stderr).trim();
              failures.push(commitLine);
            }
          }
        } else {
          commitLine = "hooks ok; unborn HEAD";
        }
      }

      const ready = failures.length === 0;
      const lines = [
        `Scope:   ${scopeDir} (mode=${modeOn ? "on" : "off"})`,
        `HEAD:    ${head ?? "unborn"}`,
        `Check:   ${checkLine}`,
        `Review:  ${reviewLine}`,
        `Commits: ${commitLine}`,
        `Ready:   ${ready ? "YES" : `NO (${failures.join("; ")})`}`,
      ];
      return textResult(lines.join("\n"), { ready, head, failures, check: lastChk, review: lastRev });
    },
  });

  pi.registerCommand("factory", {
    description: "Toggle factory mode (on | off | status).",
    handler: async (args: any, ctx: any) => {
      const cmd = String(args ?? "").trim().toLowerCase();
      if (cmd === "status") {
        const store = probeStore(ctx.cwd);
        emit(ctx, `Factory mode ${modeOn ? "on" : "off"} for ${ctx.cwd}. State: ${store}.`);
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
      if (cmd === "on" || !cmd) {
        setMode(true, ctx);
        emit(ctx, `Factory head active for ${ctx.cwd}. Send your request as a normal message.`);
        return;
      }
      setMode(true, ctx);
      emit(ctx, "Factory mode on. Send that request as a normal message, not as a command argument.");
    },
  });

  pi.registerCommand("setup-factory", {
    description: "Create or idempotently update the factory in this directory (--allow-missing-identity to skip git identity gate)",
    handler: async (args: any, ctx: any) => {
      const scopeDir = ctx.cwd;
      const tokens = typeof args === "string" ? args.trim().split(/\s+/).filter(Boolean) : [];
      const allowMissingIdentity = tokens.includes("--allow-missing-identity");
      const subagentOk = detectSubagentSupport(pi);

      if (subagentOk === false) {
        failCommand(
          ctx,
          'Missing prerequisite: no subagent extension detected. Install `pi install npm:pi-subagents` (or `npm:@tintinweb/pi-subagents`), restart Pi, and re-run /setup-factory.',
        );
        return;
      }

      const existingRes = readConfig(scopeDir);
      if (!existingRes.ok) {
        failCommand(ctx, existingRes.error);
        return;
      }

      const gitIdentity = recordedIdentity(scopeDir);
      if (!existingRes.data) {
        if (!gitIdentity && isGitRepo(scopeDir) && !allowMissingIdentity) {
          failCommand(
            ctx,
            'Setup refused: no git identity configured (user.name / user.email). Run git config user.name "..." and git config user.email "...", then re-run /setup-factory (or pass --allow-missing-identity).',
          );
          return;
        }
        const facts = inspectRepo(scopeDir);
        const hooks = wireHooks(scopeDir);
        const excl = ensurePiExcluded(scopeDir);
        const obs = observedScopes(scopeDir);
        const scopes = obs.length ? obs.map((o) => o.scope) : [...new Set([deriveRepoScope(scopeDir), "docs", "chore"])];
        const wired = facts.check ? wireRangeCheck(scopeDir, facts.check) : null;
        const config: Record<string, any> = {
          scopeDir,
          mode: "on",
          createdAt: new Date().toISOString(),
          commitScopes: scopes,
          ...(wired ? { check: { command: wired.command } } : {}),
          ...(gitIdentity ? { identity: gitIdentity } : {}),
        };
        writeConfigIfChanged(scopeDir, config);
        probeStore(scopeDir);

        const skillsDir = path.join(scopeDir, ".pi", "skills");
        const brief = [
          `Task zero for ${scopeDir}: generate and prove ${skillsDir}/verify-<app>/SKILL.md using the create-verification skill.`,
          `Include Launch, Doctor, Drive, Evidence, Cleanup, and features/ for the top 3-5 features, then run it once end to end on one feature and confirm evidence survives cleanup.`,
        ].join(" ");
        if (!verificationSkillPath(scopeDir)) {
          const zeroPath = path.join(scopeDir, TASK_ZERO_REL);
          fs.mkdirSync(path.dirname(zeroPath), { recursive: true });
          fs.writeFileSync(zeroPath, `${brief}\n`);
        }

        setMode(true, ctx);
        emit(ctx, `Factory created at ${scopeDir}.`);
        emit(ctx, `Repo: ${facts.files} files (${facts.languages.join(", ") || "no code detected"}).`);
        emit(ctx, `Identity: ${gitIdentity ? `${gitIdentity.name} <${gitIdentity.email}>` : "none recorded"}.`);
        emit(ctx, `Hooks: ${hooks.status} (${hooks.detail}). Exclude: ${excl.status} (${excl.detail}).`);
        emit(ctx, `Commit scopes: ${scopes.join(", ")}.`);
        emit(ctx, wired ? `Check: ${wired.command} (range: ${wired.action}).` : `Check: none detected (range line when ready: ${rangeWiringLine()}).`);

        if (ctx?.hasUI && !verificationSkillPath(scopeDir)) {
          try {
            pi.sendMessage({ customType: "factory-task-zero", content: brief, display: true }, { triggerTurn: true });
          } catch {
            // brief still rides in before_agent_start
          }
        }
        return;
      }

      const config = { ...existingRes.data };
      const changed: string[] = [];
      const unchanged: string[] = [];

      const hasRecId =
        typeof config?.identity?.name === "string" &&
        config.identity.name.trim() !== "" &&
        typeof config?.identity?.email === "string" &&
        config.identity.email.trim() !== "";
      if (hasRecId) {
        unchanged.push("identity");
      } else if (gitIdentity) {
        config.identity = gitIdentity;
        changed.push("identity");
      } else if (isGitRepo(scopeDir) && gitConfigValue(scopeDir, "core.hooksPath", true) !== hooksDir() && !allowMissingIdentity) {
        failCommand(ctx, "Setup refused: no identity recorded and git config has none. Set user.name/user.email and re-run.");
        return;
      } else {
        unchanged.push("identity");
      }

      const hooks = wireHooks(scopeDir);
      (hooks.status === "installed" ? changed : unchanged).push("hooks");

      const excl = ensurePiExcluded(scopeDir);
      (excl.status === "added" ? changed : unchanged).push("exclude");

      if (validScopes(config.commitScopes)) {
        unchanged.push("commitScopes");
      } else {
        const obs = observedScopes(scopeDir);
        if (obs.length) {
          config.commitScopes = obs.map((o) => o.scope);
          changed.push("commitScopes");
        } else {
          unchanged.push("commitScopes");
        }
      }

      const curCmd = typeof config?.check?.command === "string" ? config.check.command.trim() : "";
      if (!curCmd) {
        const detected = inspectRepo(scopeDir).check;
        if (detected) {
          config.check = { ...(config.check ?? {}), command: wireRangeCheck(scopeDir, detected).command };
          changed.push("check");
        } else {
          unchanged.push("check");
        }
      } else {
        const wired = wireRangeCheck(scopeDir, curCmd);
        if (wired.action === "appended" || wired.action === "replaced") {
          config.check = { ...(config.check ?? {}), command: wired.command };
          changed.push("check");
        } else {
          unchanged.push("check");
        }
      }

      writeConfigIfChanged(scopeDir, config);
      probeStore(scopeDir);
      emit(ctx, `Factory updated at ${scopeDir}.`);
      emit(ctx, `Changed: ${changed.length ? changed.join(", ") : "nothing"}.`);
      emit(ctx, `Unchanged: ${unchanged.length ? unchanged.join(", ") : "nothing"}.`);
    },
  });
}
