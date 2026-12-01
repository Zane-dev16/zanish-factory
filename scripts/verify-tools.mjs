#!/usr/bin/env node
// Deterministic gate: calls the real tool handlers with a stub ctx. No model in the loop.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const GUARD = fileURLToPath(new URL("../scripts/commit-guard.mjs", import.meta.url));
const CHECK_COMMITS = fileURLToPath(new URL("../scripts/check-commits.sh", import.meta.url));
const TRACKED_HOOKS = fileURLToPath(new URL("../scripts/hooks", import.meta.url));
const PROBE = fileURLToPath(new URL("../scripts/durable-probe.mjs", import.meta.url));
// The durable store's own pinned 1.6.0 set. The sandbox links these by real path, so the
// extension and pi-durable share one copy of each package (module identity matters to pi-ai).
const DURABLE_PACKAGES = ["pi-durable", "pi-ai", "chord", "pi-schema", "pi-telemetry", "pi-codemode"];

/**
 * A temp package copy carrying the real extension, agents, skills, and scripts, with a
 * node_modules that resolves typebox from the host and the durable store from this package.
 * `{ durable: false }` builds the same sandbox without pi-durable, to prove the tools fail
 * closed with the install line instead of writing JSON.
 */
function sandbox({ durable = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-mod-"));
  fs.cpSync(new URL("../extensions/", import.meta.url), path.join(dir, "extensions"), { recursive: true });
  fs.cpSync(new URL("../agents/", import.meta.url), path.join(dir, "agents"), { recursive: true });
  fs.mkdirSync(path.join(dir, "skills", "commit-protocol"), { recursive: true });
  fs.copyFileSync(
    new URL("../skills/commit-protocol/SKILL.md", import.meta.url),
    path.join(dir, "skills", "commit-protocol", "SKILL.md"),
  );
  // The extension resolves the running package's install-hooks.sh and check-commits.sh from its
  // own location, so the sandbox carries the real scripts and setup exercises the real files.
  fs.cpSync(new URL("../scripts/", import.meta.url), path.join(dir, "scripts"), { recursive: true });
  const piAgentDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
  const candidates = [
    ...String(process.env.FACTORY_HOST_MODULES || "").split(":"),
    path.join(PACKAGE_ROOT, "node_modules"),
    path.join(piAgentDir, "npm", "node_modules"),
    path.join(os.homedir(), ".pi", "agent", "npm", "node_modules"),
  ].filter((p) => p && fs.existsSync(path.join(p, "typebox")));
  if (!candidates.length) throw new Error("cannot find typebox in package or host module dirs (set FACTORY_HOST_MODULES or run npm install)");
  const modules = path.join(dir, "node_modules");
  fs.mkdirSync(modules, { recursive: true });
  fs.symlinkSync(path.join(candidates[0], "typebox"), path.join(modules, "typebox"), "dir");
  if (durable) {
    fs.mkdirSync(path.join(modules, "@earendil-works"), { recursive: true });
    for (const name of DURABLE_PACKAGES) {
      const source = path.join(PACKAGE_ROOT, "node_modules", "@earendil-works", name);
      if (!fs.existsSync(source))
        throw new Error(
          `the factory store needs @earendil-works/${name} in this package: npm install @earendil-works/pi-durable@1.6.0`,
        );
      fs.symlinkSync(source, path.join(modules, "@earendil-works", name), "dir");
    }
  }
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}\n');
  return { dir, extPath: path.join(dir, "extensions", "factory.ts") };
}

// One factory module per sandbox, plus the durable module of that same sandbox: reading state
// through the sandbox's own durable module reads the store the tools just committed to.
const sandboxModules = new Map();

async function loadSandbox({ dir, extPath }) {
  const factory = await import(pathToFileURL(extPath).href);
  const durableDir = pathToFileURL(path.join(dir, "extensions", "durable", "index.ts")).href;
  sandboxModules.set(factory, await import(durableDir));
  return factory;
}

async function importSandbox(options = {}) {
  return loadSandbox(sandbox(options));
}

function durableOf(factory = mod) {
  const durable = sandboxModules.get(factory);
  if (!durable) throw new Error("no durable module for this sandbox");
  return durable;
}

let mod;
// The primary sandbox root carries the copied scripts/, so setup tests compare against the
// hooks and range-check paths the running extension resolves, not the real checkout's.
let MOD_ROOT = "";
try {
  const first = sandbox();
  MOD_ROOT = first.dir;
  mod = await loadSandbox(first);
} catch (error) {
  console.error(`FAIL: cannot load the extension. ${error.message}`);
  process.exit(1);
}

async function freshModule() {
  try {
    return await importSandbox();
  } catch (error) {
    throw new Error(`cannot load a fresh extension module: ${error.message}`);
  }
}

async function freshModuleWithoutDurable() {
  try {
    return await importSandbox({ durable: false });
  } catch (error) {
    throw new Error(`cannot load a fresh extension module without pi-durable: ${error.message}`);
  }
}

let pass = 0;
let fail = 0;
const dirs = [];

function record(good, message, got) {
  if (good) {
    pass += 1;
    console.log(`PASS: ${message}`);
    return;
  }
  fail += 1;
  console.log(`FAIL: ${message}${got ? `; got ${got}` : ""}`);
}

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-tools-"));
  dirs.push(dir);
  return dir;
}

function harness(cwd, options = {}, m = mod) {
  const ui = { hasUI: false, confirm: true, select: 0, ...options };
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const entries = [];
  const piCalls = { sendUserMessage: [], sendMessage: [] };
  const notices = [];
  m.default({
    registerTool: (def) => tools.set(def.name, def),
    registerCommand: (name, def) => commands.set(name, def),
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
    on: (name, fn) => handlers.set(name, fn),
    sendUserMessage: (text, options) => piCalls.sendUserMessage.push({ text, options }),
    sendMessage: (message, options) => piCalls.sendMessage.push({ message, options }),
    ...(Array.isArray(ui.hostTools) ? { getAllTools: () => ui.hostTools.map((name) => ({ name })) } : {}),
  });
  const subagentCalls = [];
  const ctx = {
    cwd,
    hasUI: ui.hasUI,
    tools: [{ name: "bash" }],
    sessionManager: { getBranch: () => entries, getEntries: () => entries },
    ui: {
      notify: (text) => notices.push(text),
      confirm: async (question, body) =>
        typeof ui.confirm === "function" ? ui.confirm(question, body) : ui.confirm,
      select: async (question, choices) => {
        if (typeof ui.select === "function") return ui.select(question, choices);
        if (typeof ui.select === "string") return choices.find((c) => c.includes(ui.select)) ?? choices[0];
        return choices[ui.select] ?? choices[0];
      },
      setStatus: () => {},
    },
    executeTool: async (name, args) => {
      subagentCalls.push({ name, args });
      if (name === "bash") {
        const text =
          ui.bashResult === undefined
            ? defaultBashResult(args?.command)
            : typeof ui.bashResult === "function"
              ? ui.bashResult(args?.command)
              : ui.bashResult;
        return {
          toolCall: { name, arguments: args },
          result: { content: [{ type: "text", text }] },
          isError: ui.bashError === true,
        };
      }
      if (name === "subagent" && ui.subagentFails === true) {
        return { toolCall: { name, arguments: args }, result: { content: [{ type: "text", text: "nested spawn unavailable" }] }, isError: true };
      }
      if (name === "subagent" && typeof ui.subagentError === "string") {
        if (ui.subagentThrows === true) throw new Error(ui.subagentError);
        return { toolCall: { name, arguments: args }, result: { content: [{ type: "text", text: ui.subagentError }] }, isError: true };
      }
      if (name === "subagent" && args?.task?.includes("MAKE-IT-FAIL")) {
        return { toolCall: { name, arguments: args }, result: { content: [{ type: "text", text: "child refused" }] }, isError: true };
      }
      return {
        toolCall: { name, arguments: args },
        result: { content: [{ type: "text", text: "subagent-stub" }] },
        isError: false,
      };
    },
  };
  const call = async (name, params) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    const res = await tool.execute("id", params, null, null, ctx);
    return res.content.map((c) => c.text || "").join(" ");
  };
  const run = async (name, args = "") => {
    const command = commands.get(name);
    if (!command) throw new Error(`no command ${name}`);
    await command.handler(args, ctx);
  };
  const emit = async (name, event) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`no handler ${name}`);
    return handler(event, ctx);
  };
  return { call, run, emit, entries, ctx, subagentCalls, ui, tools, piCalls, notices };
}

// Answers like a repo where the fake shas exist: the default bash result parses the command, so
// explicit per-test overrides only have to say what is special about that test.
function defaultBashResult(command) {
  const text = String(command ?? "");
  if (text.includes("merge-base --is-ancestor")) return "REACHED:master";
  if (text.includes("printf 'CHECK:")) return "CHECK:abcdef1:0:\ndefault check output";
  const probe = text.match(/rev-parse --verify(?: --quiet)? '([A-Za-z0-9_./-]+)/);
  if (probe) return `EXISTS:${probe[1]}`;
  return "";
}

// Answers the CHECK marker with whatever that test needs, and behaves like a normal repo otherwise.
function checkStub({ commit = "abcdef1", code = 0, dirty = false, summary = "stub check output" } = {}) {
  return (command) => {
    if (String(command ?? "").includes("printf 'CHECK:"))
      return `CHECK:${commit}:${code}:${dirty ? "dirty" : ""}\n${summary}`;
    return defaultBashResult(command);
  };
}

function withCheck(dir, command = "npm test") {
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".pi", "factory.json"),
    `${JSON.stringify(
      { scopeDir: dir, check: { command }, identity: { name: "Test Dev", email: "dev@example.com" } },
      null,
      2,
    )}\n`,
  );
}

// A fake repo that knows exactly these commits and answers MISSING for any other.
function repoWithCommits(...commits) {
  return (command) => {
    const probe = String(command ?? "").match(/rev-parse --verify(?: --quiet)? '([A-Za-z0-9_./-]+)/);
    if (!probe) return defaultBashResult(command);
    return commits.includes(probe[1]) ? `EXISTS:${probe[1]}` : "MISSING";
  };
}

function fakeVerify(dir) {
  fs.mkdirSync(path.join(dir, ".pi", "skills", "verify-app"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".pi", "skills", "verify-app", "SKILL.md"),
    "---\nname: verify-app\ndescription: fake\n---\n",
  );
}

function fakeRepo(dir) {
  fs.writeFileSync(path.join(dir, "README.md"), "# repo\n");
  fs.writeFileSync(path.join(dir, "app.tsx"), "export default 1;\n");
  fs.writeFileSync(path.join(dir, "app.test.ts"), "test('x', () => {});\n");
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "app", dependencies: { "react-native": "1" } }),
  );
}

// JSON fixtures and probe stdout are test-owned, but a malformed value should name what broke
// instead of surfacing a bare parser error from a bare JSON.parse.
function readJson(file) {
  const label = typeof file === "string" ? file : String(file);
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`invalid JSON at ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`invalid JSON in ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readConfig(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, ".pi", "factory.json"), "utf8"));
  } catch (error) {
    throw new Error(`unreadable factory config: ${error.message}`);
  }
}

// The durable ledger record for a task, read through the sandbox module that wrote it.
async function readTaskFile(dir, taskId, factory = mod) {
  const task = await durableOf(factory).readTask(dir, taskId);
  if (!task) throw new Error(`no durable task state for ${taskId}`);
  return task;
}

async function readLedgerFile(dir, factory = mod) {
  return durableOf(factory).readLedger(dir);
}

// The durable factory.task anchor behind a ledger task, read through the same sandbox session.
async function readAnchor(dir, taskId, factory = mod) {
  const durable = durableOf(factory);
  const task = await durable.readTask(dir, taskId);
  const store = await durable.storeFor(dir);
  const record = await store.harness.getTask(task.anchorTaskId, store.runtime.context);
  return { id: task.anchorTaskId, status: record?.state?.status, state: record?.state };
}

async function waitForAnchor(dir, taskId, wanted, factory = mod) {
  let anchor = await readAnchor(dir, taskId, factory);
  for (let attempt = 0; attempt < 100 && anchor.status !== wanted; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    anchor = await readAnchor(dir, taskId, factory);
  }
  return anchor;
}

// One role session's committed `factory.role` record, read through the sandbox module that wrote it.
async function readRoleSession(dir, taskId, role, factory = mod) {
  const task = await readTaskFile(dir, taskId, factory);
  const session = task.sessions.filter((entry) => entry.role === role).at(-1);
  if (!session) return null;
  const store = await durableOf(factory).storeFor(dir);
  const record = await store.harness.getTask(session.taskId, store.runtime.context);
  return { ...session, kind: record?.kind, owner: record?.owner, input: record?.input, status: record?.state?.status, state: record?.state };
}

async function readRoleSessions(dir, taskId, factory = mod) {
  const task = await readTaskFile(dir, taskId, factory);
  const store = await durableOf(factory).storeFor(dir);
  const out = [];
  for (const session of task.sessions) {
    const record = await store.harness.getTask(session.taskId, store.runtime.context);
    out.push({ ...session, kind: record?.kind, owner: record?.owner, input: record?.input, status: record?.state?.status, state: record?.state });
  }
  return out;
}

async function waitForRoleSession(dir, taskId, role, wanted = "terminal", factory = mod) {
  let session = await readRoleSession(dir, taskId, role, factory);
  for (let attempt = 0; attempt < 100 && session?.status !== wanted; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    session = await readRoleSession(dir, taskId, role, factory);
  }
  return session;
}

/** Wait until no role session is pending or running, so a second process cannot claim one. */
async function waitForSessionsQuiet(dir, taskId, factory = mod) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const sessions = await readRoleSessions(dir, taskId, factory);
    if (sessions.length && sessions.every((session) => session.status === "sleeping" || session.status === "terminal"))
      return sessions;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return readRoleSessions(dir, taskId, factory);
}

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test("builder launch needs a verify skill", async () => {
  const dir = workspace();
  const { call } = harness(dir);
  const refused = await call("launchAgent", { taskId: "t1", role: "builder", task: "build" });
  record(refused.includes("Refused: no verification skill"), "builder refused before a verify skill exists", refused);

  fakeVerify(dir);
  await call("planVerdict", { taskId: "t1", size: "small", why: "one file change" });
  const allowed = await call("launchAgent", { taskId: "t1", role: "builder", task: "build" });
  record(allowed.includes('Launched builder via delegate for "t1"'), "builder allowed once a verify skill exists", allowed);
});

test("builder waits for a size verdict", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);

  const noSize = await call("launchAgent", { taskId: "v1", role: "builder", task: "build" });
  record(
    noSize.includes('Refused: task "v1" has no size verdict. Call planVerdict'),
    "builder refused before a size verdict",
    noSize,
  );

  const verifier = await call("launchAgent", { taskId: "v1", role: "verifier", task: "verify" });
  record(
    verifier.includes('Refused: task "v1" has no size verdict'),
    "verifier refused before a size verdict",
    verifier,
  );

  const verdict = await call("planVerdict", { taskId: "v1", size: "small", why: "one screen change" });
  record(
    verdict === 'Recorded size verdict "small" for "v1" at event-1: one screen change',
    "planVerdict records the size and the why",
    verdict,
  );

  const ledger = await readLedgerFile(dir);
  const verdictEvent = ledger.events.find((event) => event.taskId === "v1");
  record(
    verdictEvent?.kind === "running" && verdictEvent?.note === "size=small: one screen change" && !verdictEvent?.commit,
    "the ledger event carries the verdict why with no commit",
    JSON.stringify(verdictEvent),
  );

  const allowed = await call("launchAgent", { taskId: "v1", role: "builder", task: "build" });
  record(allowed.includes('Launched builder via delegate for "v1"'), "builder allowed after a verdict", allowed);

  const state = await readTaskFile(dir, "v1");
  const session = await readRoleSession(dir, "v1", "builder");
  record(
    state.sessions.length === 1 &&
      state.sessions[0].role === "builder" &&
      typeof state.sessions[0].taskId === "number" &&
      state.sessions[0].lane === null &&
      state.sessions[0].launch === "nested",
    "launchAgent opens one role session, records its id, the lane, and the nested delivery",
    JSON.stringify(state.sessions),
  );
  record(
    session?.kind === "factory.role" &&
      session?.owner === state.anchorTaskId &&
      session?.input?.taskId === "v1" &&
      session?.input?.role === "builder" &&
      session?.input?.anchorTaskId === state.anchorTaskId,
    "the session is a factory.role task owned by the task's durable anchor",
    JSON.stringify({ kind: session?.kind, owner: session?.owner, input: session?.input }),
  );
});

test("architecture verdict refuses the builder without a plan", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "t2", size: "architecture", why: "migration" });

  const refused = await call("launchAgent", { taskId: "t2", role: "builder", task: "build" });
  record(
    refused ===
      `Refused: this request is architecture-sized and has no plan for "t2". Launch the planner first. Expected ${path.join(dir, ".pi", "factory", "plan", "t2.md")}.`,
    "builder refused on architecture without a plan",
    refused,
  );

  fs.mkdirSync(path.join(dir, ".pi", "factory", "plan"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "factory", "plan", "t2.md"), "# plan\n");
  const allowed = await call("launchAgent", { taskId: "t2", role: "builder", task: "build" });
  record(allowed.includes('Launched builder via delegate for "t2"'), "builder allowed once a plan exists", allowed);

  const verifier = await call("launchAgent", { taskId: "t2", role: "verifier", task: "verify" });
  record(
    verifier.includes('Launched verifier via delegate for "t2"'),
    "a verifier is not held to the plan file",
    verifier,
  );
});

test("approvals only count from a launched role", async () => {
  const dir = workspace();
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "l1", size: "small", why: "typo" });
  await call("setStatus", { taskId: "l1", status: "reviewing", commit: "abcdef1" });

  const refused = await call("recordApproval", { taskId: "l1", role: "reviewer", commit: "abcdef1", ok: true });
  record(
    refused ===
      'Refused: role "reviewer" was never dispatched for task "l1". Dispatch it with launchAgent before approving its work.',
    "approval refused for a role with no role session",
    refused,
  );
  record(
    (await readTaskFile(dir, "l1")).approvals.length === 0,
    "a refused approval records nothing",
    JSON.stringify((await readTaskFile(dir, "l1")).approvals),
  );

  await call("launchAgent", { taskId: "l1", role: "reviewer", task: "review" });
  const before = await readRoleSession(dir, "l1", "reviewer");
  const ok = await call("recordApproval", { taskId: "l1", role: "reviewer", commit: "abcdef1", ok: true });
  record(
    ok === 'Recorded reviewer approval for "l1" at abcdef1: ok=true.',
    "approval allowed once the role session exists",
    ok,
  );
  const settled = await waitForRoleSession(dir, "l1", "reviewer");
  record(
    before?.status === "sleeping" &&
      settled?.status === "terminal" &&
      settled.state?.outcome?.status === "completed" &&
      settled.state?.outcome?.result?.role === "reviewer" &&
      settled.state?.outcome?.result?.commit === "abcdef1" &&
      settled.state?.outcome?.result?.ok === true,
    "the approval settles the live session with { role, commit, ok } as its terminal outcome",
    JSON.stringify({ before: before?.status, after: settled?.state?.outcome }),
  );

  await call("launchAgent", { taskId: "l1", role: "docs-updater", task: "document" });
  const docs = await call("recordApproval", { taskId: "l1", role: "docs-updater", commit: "abcdef1", ok: true });
  record(
    docs === 'Recorded docs-updater approval for "l1" at abcdef1: ok=true.',
    "a docs-updater approval round-trips",
    docs,
  );
});

test("duplicate dispatch keeps both role sessions and an approval closes the newest", async () => {
  const dir = workspace();
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "dup1", size: "small", why: "duplicate probe" });
  await call("setStatus", { taskId: "dup1", status: "reviewing", commit: "abcdef1" });
  await call("launchAgent", { taskId: "dup1", role: "reviewer", task: "review once" });
  await call("launchAgent", { taskId: "dup1", role: "reviewer", task: "review twice" });

  const before = await readTaskFile(dir, "dup1");
  record(
    before.sessions.length === 2 && before.sessions.every((session) => session.role === "reviewer"),
    "duplicate dispatch keeps both role sessions",
    JSON.stringify(before.sessions),
  );
  record(
    !("dispatched" in before) && before.sessions.every((session) => typeof session.taskId === "number"),
    "the ledger task carries sessions instead of a dispatch array",
    JSON.stringify(Object.keys(before)),
  );
  const gate = await call("canMerge", { taskId: "dup1" });
  record(
    gate.includes("(dispatched: reviewer)"),
    "the gate's role label deduplicates duplicate sessions in dispatch order",
    gate,
  );

  const ok = await call("recordApproval", { taskId: "dup1", role: "reviewer", commit: "abcdef1", ok: true });
  record(ok === 'Recorded reviewer approval for "dup1" at abcdef1: ok=true.', "the approval records", ok);
  const newest = await waitForRoleSession(dir, "dup1", "reviewer");
  const after = await readRoleSessions(dir, "dup1");
  record(
    after[0]?.status === "sleeping" &&
      newest?.status === "terminal" &&
      newest.state?.outcome?.result?.commit === "abcdef1",
    "the approval closes the newest live session and leaves the older one live",
    JSON.stringify(after.map((session) => `${session.taskId}:${session.status}`)),
  );
  const firstStored = await readTaskFile(dir, "dup1");
  record(
    firstStored.approvals.length === 1 && firstStored.approvals[0].sessionTaskId === newest?.taskId,
    "the approval names the session that produced the verdict",
    JSON.stringify(firstStored.approvals),
  );

  // The same verdict from the same terminal session is an idempotent re-record, not a new run.
  const idem = await call("recordApproval", { taskId: "dup1", role: "reviewer", commit: "abcdef1", ok: true });
  record(idem === 'Recorded reviewer approval for "dup1" at abcdef1: ok=true.', "re-recording the same verdict is idempotent", idem);
  const idemStored = await readTaskFile(dir, "dup1");
  record(
    idemStored.sessions.length === 2 && idemStored.approvals[0].sessionTaskId === newest?.taskId,
    "the idempotent approval names the same terminal session and opens no new run",
    JSON.stringify({ sessions: idemStored.sessions.length, approvals: idemStored.approvals }),
  );

  // A session that already produced a verdict cannot change it: a different commit or ok needs a
  // new role run, and the refusal names both the old verdict and the repair.
  const again = await call("recordApproval", { taskId: "dup1", role: "reviewer", commit: "fedcba9", ok: false });
  record(
    again.startsWith("Refused:") &&
      again.includes("already recorded role reviewer, commit abcdef1, ok=true") &&
      again.includes('launchAgent("dup1","reviewer")') &&
      again.includes('recordApproval("dup1","reviewer",fedcba9,false)'),
    "a closed session refuses a different verdict and names the relaunch",
    again,
  );
  const receipt = await readRoleSessions(dir, "dup1");
  const stored = await readTaskFile(dir, "dup1");
  record(
    receipt[1]?.status === "terminal" &&
      receipt[1].state?.outcome?.result?.commit === "abcdef1" &&
      receipt[1].state?.outcome?.result?.ok === true,
    "a refused re-approval keeps the closed session's durable receipt",
    JSON.stringify(receipt[1]?.state?.outcome),
  );
  record(
    stored.approvals.length === 1 && stored.approvals[0].commit === "abcdef1" && stored.approvals[0].ok === true,
    "a refused re-approval leaves the prior approval in place",
    JSON.stringify(stored.approvals),
  );

  // A new launch opens a fresh session, which can record the new verdict.
  await call("launchAgent", { taskId: "dup1", role: "reviewer", task: "review again" });
  const fresh = await call("recordApproval", { taskId: "dup1", role: "reviewer", commit: "fedcba9", ok: false });
  record(fresh === 'Recorded reviewer approval for "dup1" at fedcba9: ok=false.', "a new role run records a different verdict", fresh);
  const replaced = await readTaskFile(dir, "dup1");
  record(
    replaced.approvals.length === 1 &&
      replaced.approvals[0].commit === "fedcba9" &&
      replaced.approvals[0].ok === false &&
      replaced.approvals[0].sessionTaskId === replaced.sessions.at(-1).taskId,
    "the new approval replaces the prior one and names the new session",
    JSON.stringify(replaced.approvals),
  );
});

test("a false verdict needs a new role run to become a pass", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "rv1", size: "small", why: "verdict probe" });
  await call("setStatus", { taskId: "rv1", status: "reviewing", commit: "abcdef1" });
  await call("launchAgent", { taskId: "rv1", role: "verifier", task: "verify" });

  const no = await call("recordApproval", { taskId: "rv1", role: "verifier", commit: "abcdef1", ok: false });
  record(no === 'Recorded verifier approval for "rv1" at abcdef1: ok=false.', "a false verdict is itself a valid approval", no);
  const saved = await readTaskFile(dir, "rv1");
  record(
    saved.approvals.length === 1 && saved.approvals[0].ok === false && typeof saved.approvals[0].sessionTaskId === "number",
    "the false approval carries its session receipt",
    JSON.stringify(saved.approvals),
  );
  const settled = await waitForRoleSession(dir, "rv1", "verifier");
  record(
    settled?.status === "terminal" && settled.state?.outcome?.result?.ok === false,
    "the false verdict settles the live session false",
    JSON.stringify(settled?.state?.outcome),
  );

  const flip = await call("recordApproval", { taskId: "rv1", role: "verifier", commit: "abcdef1", ok: true });
  record(
    flip.startsWith("Refused:") && flip.includes("already recorded role verifier, commit abcdef1, ok=false") && flip.includes('launchAgent("rv1","verifier")'),
    "a false verdict cannot be flipped without a new role run",
    flip,
  );
  const kept = await readTaskFile(dir, "rv1");
  record(
    kept.approvals.length === 1 && kept.approvals[0].ok === false,
    "the refused flip leaves the false approval in place",
    JSON.stringify(kept.approvals),
  );

  await call("launchAgent", { taskId: "rv1", role: "verifier", task: "verify again" });
  const yes = await call("recordApproval", { taskId: "rv1", role: "verifier", commit: "abcdef1", ok: true });
  record(
    yes === 'Recorded verifier approval for "rv1" at abcdef1: ok=true. This approval rests on the recorded role session because no check is configured for this scope.',
    "a new role run can pass after a false verdict",
    yes,
  );
  const flipped = await readTaskFile(dir, "rv1");
  record(
    flipped.approvals.length === 1 &&
      flipped.approvals[0].ok === true &&
      flipped.approvals[0].sessionTaskId === flipped.sessions.at(-1).taskId,
    "the pass replaces the false approval and names the new session",
    JSON.stringify(flipped.approvals),
  );
});

test("an aborted role session cannot back an approval", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "ab1", size: "small", why: "abort probe" });
  await call("launchAgent", { taskId: "ab1", role: "reviewer", task: "review" });
  await call("setStatus", { taskId: "ab1", status: "abandoned" });
  const aborted = await waitForRoleSession(dir, "ab1", "reviewer");
  record(
    aborted?.status === "terminal" && aborted.state?.outcome?.status === "aborted",
    "abandoning the task records an aborted session",
    JSON.stringify(aborted?.state?.outcome),
  );
  await call("setStatus", { taskId: "ab1", status: "running" });

  const refused = await call("recordApproval", { taskId: "ab1", role: "reviewer", commit: "abcdef1", ok: true });
  record(
    refused.startsWith("Refused:") &&
      refused.includes("is aborted") &&
      refused.includes("A relaunch is required") &&
      refused.includes('launchAgent("ab1","reviewer")'),
    "an aborted session is refused and names the relaunch",
    refused,
  );
  record(
    (await readTaskFile(dir, "ab1")).approvals.length === 0,
    "an aborted session records no approval",
    JSON.stringify((await readTaskFile(dir, "ab1")).approvals),
  );

  await call("launchAgent", { taskId: "ab1", role: "reviewer", task: "review again" });
  const ok = await call("recordApproval", { taskId: "ab1", role: "reviewer", commit: "abcdef1", ok: true });
  record(ok === 'Recorded reviewer approval for "ab1" at abcdef1: ok=true.', "a relaunched session can approve", ok);
});

test("the merge gate reads the terminal session, not the approval alone", async () => {
  const dir = workspace();
  fakeVerify(dir);
  fs.writeFileSync(path.join(dir, ".pi", "factory.json"), '{"scopeDir":"."}\n');
  const { call, run, notices } = harness(dir, { hasUI: true });
  const durable = durableOf(mod);
  await call("planVerdict", { taskId: "fg1", size: "small", why: "forged receipt" });
  await call("launchAgent", { taskId: "fg1", role: "builder", task: "build" });
  await call("setStatus", { taskId: "fg1", status: "reviewing", commit: "abcdef1" });

  // A pre-session approval has no receipt and can never gate, even with dispatched roles forged.
  await durable.updateTask(dir, "fg1", (t) => {
    t.approvals = [{ role: "reviewer", commit: "abcdef1", ok: true }];
    t.dispatched = ["reviewer", "verifier"];
  });
  const bare = await call("canMerge", { taskId: "fg1" });
  record(
    bare.startsWith('Task "fg1" has a reviewer approval at abcdef1 with no role session receipt') &&
      bare.includes('launchAgent("fg1","reviewer")') &&
      bare.includes('recordApproval("fg1","reviewer",abcdef1,true)'),
    "an approval with no session receipt is refused with the repair",
    bare,
  );
  const normalized = await readTaskFile(dir, "fg1");
  record(
    !("dispatched" in normalized) && !("worktreePath" in normalized),
    "the old dispatch latch and bare path are deleted on read, never revived",
    JSON.stringify(Object.keys(normalized)),
  );
  await run("factory", "tasks");
  record(
    notices.some((n) => n.includes("fg1: reviewing, small, abcdef1, dispatched: builder, missing: reviewer, verifier")),
    "the listing agrees with the gate about the missing receipt",
    JSON.stringify(notices),
  );

  // An approval naming a session that does not exist is not evidence.
  await durable.updateTask(dir, "fg1", (t) => {
    t.approvals = [{ role: "reviewer", commit: "abcdef1", ok: true, sessionTaskId: 987654 }];
  });
  const missing = await call("canMerge", { taskId: "fg1" });
  record(missing.includes("whose role session 987654 is missing"), "an approval naming a missing session is refused", missing);

  // A live session is not a terminal receipt, even if the approval claims one.
  await call("launchAgent", { taskId: "fg1", role: "reviewer", task: "review" });
  const liveSession = (await readTaskFile(dir, "fg1")).sessions.at(-1);
  await durable.updateTask(dir, "fg1", (t) => {
    t.approvals = [{ role: "reviewer", commit: "abcdef1", ok: true, sessionTaskId: liveSession.taskId }];
  });
  const live = await call("canMerge", { taskId: "fg1" });
  record(live.includes(`whose role session ${liveSession.taskId} is sleeping`), "a live session is not a terminal receipt", live);

  // A terminal session that recorded a different verdict cannot be presented as a pass.
  await call("recordApproval", { taskId: "fg1", role: "reviewer", commit: "abcdef1", ok: false });
  await durable.updateTask(dir, "fg1", (t) => {
    t.approvals = [{ role: "reviewer", commit: "abcdef1", ok: true, sessionTaskId: liveSession.taskId }];
  });
  const mismatched = await call("canMerge", { taskId: "fg1" });
  record(
    mismatched.includes(`whose role session ${liveSession.taskId} recorded role reviewer, commit abcdef1, ok=false`),
    "a terminal session's different verdict is refused even when the approval claims a pass",
    mismatched,
  );
  await run("factory", "tasks");
  record(
    notices.some((n) => n.includes("fg1: reviewing, small, abcdef1, dispatched: builder, reviewer, missing: reviewer, verifier")),
    "the listing agrees with the gate about a mismatched receipt",
    JSON.stringify(notices),
  );
});

test("a role-session receipt cannot be borrowed across tasks", async () => {
  const dir = workspace();
  fakeVerify(dir);
  fs.writeFileSync(path.join(dir, ".pi", "factory.json"), '{"scopeDir":"."}\n');
  const { call, run, notices } = harness(dir, { hasUI: true });
  const durable = durableOf(mod);

  // Task A earns a genuine terminal verifier receipt at abcdef1.
  await call("planVerdict", { taskId: "borrow1a", size: "small", why: "owns a receipt" });
  await call("launchAgent", { taskId: "borrow1a", role: "builder", task: "build" });
  await call("launchAgent", { taskId: "borrow1a", role: "verifier", task: "verify" });
  await call("setStatus", { taskId: "borrow1a", status: "reviewing", commit: "abcdef1" });
  await call("launchAgent", { taskId: "borrow1a", role: "reviewer", task: "review" });
  await call("recordApproval", { taskId: "borrow1a", role: "reviewer", commit: "abcdef1", ok: true });
  const approved = await call("recordApproval", { taskId: "borrow1a", role: "verifier", commit: "abcdef1", ok: true });
  record(
    approved.startsWith('Recorded verifier approval for "borrow1a" at abcdef1: ok=true.'),
    "task A records a genuine verifier approval",
    approved,
  );
  const aVerifier = await waitForRoleSession(dir, "borrow1a", "verifier");
  record(
    aVerifier?.status === "terminal" &&
      aVerifier.state?.outcome?.result?.commit === "abcdef1" &&
      aVerifier.state?.outcome?.result?.ok === true &&
      aVerifier.input?.taskId === "borrow1a",
    "task A's verifier session is terminal at the approved commit with its own input",
    JSON.stringify({ status: aVerifier?.status, result: aVerifier?.state?.outcome?.result, input: aVerifier?.input }),
  );
  const ownGate = await call("canMerge", { taskId: "borrow1a" });
  record(ownGate === 'Task "borrow1a" meets the merge gate at abcdef1.', "the genuine receipt still gates its own task", ownGate);

  // Task B launches only builder and reviewer: it never earned a verifier session.
  await call("planVerdict", { taskId: "borrow1b", size: "small", why: "borrows a receipt" });
  await call("launchAgent", { taskId: "borrow1b", role: "builder", task: "build" });
  await call("launchAgent", { taskId: "borrow1b", role: "reviewer", task: "review" });
  await call("setStatus", { taskId: "borrow1b", status: "reviewing", commit: "abcdef1" });
  await call("recordApproval", { taskId: "borrow1b", role: "reviewer", commit: "abcdef1", ok: true });
  const bSessionsBefore = (await readTaskFile(dir, "borrow1b")).sessions.length;

  // The forged approval claims task A's verifier receipt for task B at the same commit and ok.
  await durable.updateTask(dir, "borrow1b", (t) => {
    t.approvals = t.approvals
      .filter((a) => a.role !== "verifier")
      .concat({ role: "verifier", commit: "abcdef1", ok: true, sessionTaskId: aVerifier.taskId });
  });
  const gate = await call("canMerge", { taskId: "borrow1b" });
  record(
    gate.startsWith('Task "borrow1b" has a verifier approval at abcdef1') &&
      gate.includes(`whose role session ${aVerifier.taskId} belongs to task "borrow1a", not "borrow1b"`) &&
      gate.includes('launchAgent("borrow1b","verifier")'),
    "a receipt borrowed from another task is refused by the task it belongs to",
    gate,
  );
  const refusedMerge = await call("mergeTask", { taskId: "borrow1b" });
  const afterMerge = await readTaskFile(dir, "borrow1b");
  record(
    refusedMerge === gate && afterMerge.status === "reviewing" && afterMerge.commit === "abcdef1",
    "a refused merge does not flip the task's status",
    JSON.stringify({ refusedMerge, status: afterMerge.status }),
  );
  await run("factory", "tasks");
  record(
    notices.some((n) => n.includes("borrow1b: reviewing, small, abcdef1, dispatched: builder, reviewer, missing: verifier")),
    "the listing agrees that the borrowed verifier receipt is missing",
    JSON.stringify(notices.filter((n) => n.startsWith("borrow1"))),
  );
  const bSessionsAfter = (await readTaskFile(dir, "borrow1b")).sessions;
  record(
    bSessionsAfter.length === bSessionsBefore && bSessionsAfter.every((session) => session.role !== "verifier"),
    "the refused gate opened no verifier session for task B",
    JSON.stringify(bSessionsAfter.map((session) => `${session.role}:${session.taskId}`)),
  );

  // A session of the right task but the wrong role is refused by the role it actually recorded.
  const bBuilder = (await readTaskFile(dir, "borrow1b")).sessions.find((session) => session.role === "builder");
  await durable.updateTask(dir, "borrow1b", (t) => {
    t.approvals = t.approvals
      .filter((a) => a.role !== "reviewer")
      .concat({ role: "reviewer", commit: "abcdef1", ok: true, sessionTaskId: bBuilder.taskId });
  });
  const roleGate = await call("canMerge", { taskId: "borrow1b" });
  record(
    roleGate.includes(`whose role session ${bBuilder.taskId} is a builder-role session, not reviewer`),
    "a different-role receipt is refused with the role it recorded",
    roleGate,
  );
});

test("the unsettled receipt note names the timeout and stays fail-closed", () => {
  const { unsettledReceiptNote } = durableOf(mod);
  const live = { taskId: 4242, kind: "factory.role", status: "sleeping", abortRequested: false, owner: 1, input: null, outcome: null };
  const terminal = { ...live, status: "terminal" };
  const nullNote = unsettledReceiptNote(null, 2000);
  record(
    nullNote.includes("2000 ms") && nullNote.includes("fail-closed") && nullNote.includes("recorded"),
    "the note for a null session names the timeout and the fail-closed gate",
    nullNote,
  );
  const liveNote = unsettledReceiptNote(live, 2000);
  record(
    liveNote.includes("4242") && liveNote.includes("2000 ms") && liveNote.includes("fail-closed"),
    "the note for a live session names its id, the timeout, and the fail-closed gate",
    liveNote,
  );
  record(unsettledReceiptNote(terminal, 2000) === "", "a terminal session needs no note", unsettledReceiptNote(terminal, 2000));
});

test("the gate refuses a receipt whose session never settled", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);
  const durable = durableOf(mod);
  await call("planVerdict", { taskId: "to1", size: "small", why: "timeout probe" });
  await call("launchAgent", { taskId: "to1", role: "builder", task: "build" });
  await call("setStatus", { taskId: "to1", status: "reviewing", commit: "abcdef1" });
  await call("launchAgent", { taskId: "to1", role: "reviewer", task: "review" });
  const live = (await readTaskFile(dir, "to1")).sessions.at(-1);
  // The exact shape a timed-out wait leaves behind: the approval is committed and its role
  // session has not reached terminal, so the receipt the gate wants does not exist yet.
  await durable.updateTask(dir, "to1", (t) => {
    t.approvals = [{ role: "reviewer", commit: "abcdef1", ok: true, sessionTaskId: live.taskId }];
  });
  const refused = await call("canMerge", { taskId: "to1" });
  record(
    refused.includes(`whose role session ${live.taskId} is sleeping`) && refused.includes("Next:"),
    "the gate refuses the unsettled receipt and names the live session",
    refused,
  );

  // Once that session settles, the same approval is a receipt and the gate moves on.
  await call("recordApproval", { taskId: "to1", role: "reviewer", commit: "abcdef1", ok: true });
  const after = await call("canMerge", { taskId: "to1" });
  record(after.includes("lacks verifier approval"), "a terminal session turns the same approval into a receipt", after);
});

test("a settled approval carries no timeout note", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);
  await call("launchAgent", { taskId: "st1", role: "reviewer", task: "review" });
  const text = await call("recordApproval", { taskId: "st1", role: "reviewer", commit: "abcdef1", ok: true });
  record(
    text === 'Recorded reviewer approval for "st1" at abcdef1: ok=true.',
    "a settled approval's text carries no timeout note",
    text,
  );
  record(!text.includes("fail-closed") && !text.includes(" ms"), "no timeout wording leaks into a settled approval", text);
});

test("an approval receipt must be a role session, not just any task record", async () => {
  const dir = workspace();
  fakeVerify(dir);
  fs.writeFileSync(path.join(dir, ".pi", "factory.json"), '{"scopeDir":"."}\n');
  const { call } = harness(dir, { hasUI: true });
  const durable = durableOf(mod);

  await call("planVerdict", { taskId: "kind1", size: "small", why: "forged kind" });
  for (const role of ["builder", "reviewer"]) await call("launchAgent", { taskId: "kind1", role, task: "do" });
  await call("setStatus", { taskId: "kind1", status: "reviewing", commit: "abcdef1" });
  await call("recordApproval", { taskId: "kind1", role: "reviewer", commit: "abcdef1", ok: true });
  const seed = await readTaskFile(dir, "kind1");
  const anchor = seed.anchorTaskId;
  record(typeof anchor === "number", "the task has a durable anchor to point the forged approval at", JSON.stringify(anchor));

  // The forged verifier receipt names the task's own `factory.task` anchor. Its input names this
  // very task, so only the record kind can tell that it is not a role session.
  await durable.updateTask(dir, "kind1", (t) => {
    t.approvals = t.approvals
      .filter((a) => a.role !== "verifier")
      .concat({ role: "verifier", commit: "abcdef1", ok: true, sessionTaskId: anchor });
  });
  const gate = await call("canMerge", { taskId: "kind1" });
  record(
    gate.startsWith('Task "kind1" has a verifier approval at abcdef1') &&
      gate.includes(`whose role session ${anchor} is a factory.task record, not a factory.role session`) &&
      gate.includes('launchAgent("kind1","verifier")'),
    "the gate names a non-role record by its kind, not as a role",
    gate,
  );
  const merge = await call("mergeTask", { taskId: "kind1" });
  record(
    merge === gate && (await readTaskFile(dir, "kind1")).status === "reviewing",
    "the kind-refused gate blocks the merge without changing the task",
    JSON.stringify({ merge, status: (await readTaskFile(dir, "kind1")).status }),
  );

  // recordApproval reads the same receipt, so it must name the kind too instead of treating the
  // anchor as a role session that recorded nothing.
  await durable.updateTask(dir, "kind1", (t) => {
    t.sessions.push({ role: "verifier", taskId: anchor, at: "2026-01-01T00:00:00.000Z", lane: null, launch: "handoff" });
  });
  const approvalsBefore = JSON.stringify((await readTaskFile(dir, "kind1")).approvals);
  const approved = await call("recordApproval", { taskId: "kind1", role: "verifier", commit: "abcdef1", ok: true });
  record(
    approved.startsWith(
      `Refused: the newest verifier session ${anchor} for task "kind1" is a factory.task record, not a factory.role session`,
    ),
    "recordApproval names a non-role receipt by its kind",
    approved,
  );
  record(
    JSON.stringify((await readTaskFile(dir, "kind1")).approvals) === approvalsBefore,
    "the kind refusal records no approval",
    JSON.stringify((await readTaskFile(dir, "kind1")).approvals),
  );
});

test("a merged task refuses a new role session", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "mg1", size: "small", why: "merged probe" });
  for (const role of ["builder", "verifier", "reviewer"])
    await call("launchAgent", { taskId: "mg1", role, task: "do" });
  await call("setStatus", { taskId: "mg1", status: "reviewing", commit: "abcdef1" });
  await call("recordApproval", { taskId: "mg1", role: "reviewer", commit: "abcdef1", ok: true });
  await call("recordApproval", { taskId: "mg1", role: "verifier", commit: "abcdef1", ok: true });
  const merged = await call("mergeTask", { taskId: "mg1" });
  record(merged === 'Task "mg1" meets the merge gate at abcdef1.', "the task merges", merged);

  const before = await readTaskFile(dir, "mg1");
  const refused = await call("launchAgent", { taskId: "mg1", role: "planner", task: "plan" });
  record(
    refused ===
      'Refused: task "mg1" is merged. Its factory task is terminal, so it cannot own a new role session. Next: open a new task.',
    "a merged task refuses a new role session with a terminal-task message",
    refused,
  );
  const after = await readTaskFile(dir, "mg1");
  record(
    after.sessions.length === before.sessions.length,
    "a refused launch records no session",
    JSON.stringify(after.sessions.map((session) => session.role)),
  );
});

test("a size verdict cannot shrink once build work starts", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);
  const plan = path.join(dir, ".pi", "factory", "plan");
  fs.mkdirSync(plan, { recursive: true });
  fs.writeFileSync(path.join(plan, "shrink1.md"), "# plan\n");

  await call("planVerdict", { taskId: "shrink1", size: "architecture", why: "rewrite" });
  await call("launchAgent", { taskId: "shrink1", role: "builder", task: "build" });
  const down = await call("planVerdict", { taskId: "shrink1", size: "small", why: "never mind" });
  record(
    down ===
      'Refused: "shrink1" already dispatched a builder under a "architecture" verdict. A verdict cannot shrink after build work starts.',
    "verdict refuses to shrink after a builder dispatched",
    down,
  );
  const up = await call("planVerdict", { taskId: "shrink1", size: "architecture", why: "restated" });
  record(
    typeof up === "string" && up.startsWith('Recorded size verdict "architecture" for "shrink1"'),
    "restating the same verdict still works",
    up,
  );
});

test("a newer role session outranks the approval that preceded it", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "new1", size: "small", why: "newest session" });
  await call("launchAgent", { taskId: "new1", role: "builder", task: "build" });
  await call("setStatus", { taskId: "new1", status: "reviewing", commit: "abcdef1" });
  await call("launchAgent", { taskId: "new1", role: "reviewer", task: "review" });
  await call("recordApproval", { taskId: "new1", role: "reviewer", commit: "abcdef1", ok: true });
  const approved = await call("canMerge", { taskId: "new1" });
  record(approved.includes("lacks verifier approval"), "the reviewer approval satisfies its half of the gate", approved);

  // A re-review that never recorded a verdict is the role's last word; the older approval cannot
  // stand in for it, or a head that drops a rejection would merge on a superseded receipt.
  await call("launchAgent", { taskId: "new1", role: "reviewer", task: "review again" });
  const superseded = await call("canMerge", { taskId: "new1" });
  record(
    superseded.includes("is not the newest reviewer session"),
    "the gate refuses an approval a later role run superseded",
    superseded,
  );
  record(
    !superseded.includes("lacks verifier approval"),
    "the newer reviewer session is judged before the verifier half",
    superseded,
  );
});

test("a size verdict can grow after build work starts", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "grow1", size: "small", why: "looked small" });
  await call("launchAgent", { taskId: "grow1", role: "builder", task: "build" });
  // The work turned out to be a redesign. Refusing the raise would leave the task merging under
  // the small rules with no plan and no docs approval.
  const grown = await call("planVerdict", { taskId: "grow1", size: "architecture", why: "it is a migration" });
  record(
    grown.startsWith('Recorded size verdict "architecture" for "grow1"'),
    "a verdict can grow to architecture once build work starts",
    grown,
  );
  const after = await readTaskFile(dir, "grow1");
  record(after.size === "architecture", "the grown verdict is what the gate reads", after.size);
  const down = await call("planVerdict", { taskId: "grow1", size: "small", why: "never mind" });
  record(
    down ===
      'Refused: "grow1" already dispatched a builder under a "architecture" verdict. A verdict cannot shrink after build work starts.',
    "the grown verdict still cannot shrink",
    down,
  );
});

test("merge needs a size verdict and a dispatched builder", async () => {
  const dir = workspace();
  const { call } = harness(dir);

  await call("launchAgent", { taskId: "nb2", role: "head", task: "seed" });
  await call("setStatus", { taskId: "nb2", status: "reviewing", commit: "abcdef1" });
  const unsized = await call("canMerge", { taskId: "nb2" });
  record(
    unsized === 'Task "nb2" has no size verdict (dispatched: head). Next: planVerdict("nb2","small"|"architecture",why).',
    "merge refused without a size verdict",
    unsized,
  );

  await call("planVerdict", { taskId: "nb1", size: "small", why: "typo" });
  await call("setStatus", { taskId: "nb1", status: "reviewing", commit: "abcdef1" });
  await call("launchAgent", { taskId: "nb1", role: "reviewer", task: "review" });
  await call("recordApproval", { taskId: "nb1", role: "reviewer", commit: "abcdef1", ok: true });
  const noBuilder = await call("mergeTask", { taskId: "nb1" });
  record(noBuilder === 'Task "nb1" never dispatched a builder (dispatched: reviewer). Next: launchAgent("nb1","builder").', "merge refused when no builder was dispatched", noBuilder);
});

test("architecture merges need a plan and a docs approval", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);
  const plan = path.join(dir, ".pi", "factory", "plan");
  fs.mkdirSync(plan, { recursive: true });
  fs.writeFileSync(path.join(plan, "arch1.md"), "# plan\n");

  await call("planVerdict", { taskId: "arch1", size: "architecture", why: "rewrite" });
  await call("launchAgent", { taskId: "arch1", role: "builder", task: "build" });
  await call("launchAgent", { taskId: "arch1", role: "verifier", task: "verify" });
  await call("launchAgent", { taskId: "arch1", role: "reviewer", task: "review" });
  await call("setStatus", { taskId: "arch1", status: "reviewing", commit: "abcdef1" });
  await call("recordApproval", { taskId: "arch1", role: "reviewer", commit: "abcdef1", ok: true });
  await call("recordApproval", { taskId: "arch1", role: "verifier", commit: "abcdef1", ok: true });

  fs.rmSync(path.join(plan, "arch1.md"));
  const noPlan = await call("mergeTask", { taskId: "arch1" });
  record(
    noPlan === 'Task "arch1" is architecture-sized and has no plan at .pi/factory/plan/arch1.md (dispatched: builder, verifier, reviewer). Next: launchAgent("arch1","planner").',
    "architecture merge refused without a plan",
    noPlan,
  );

  fs.writeFileSync(path.join(plan, "arch1.md"), "# plan\n");
  const noDocs = await call("mergeTask", { taskId: "arch1" });
  record(
    noDocs === 'Task "arch1" lacks docs-updater approval for the architecture-sized change (dispatched: builder, verifier, reviewer). Next: launchAgent("arch1","docs-updater"), then recordApproval("arch1","docs-updater",abcdef1,true).',
    "architecture merge refused without a docs-updater approval",
    noDocs,
  );

  await call("launchAgent", { taskId: "arch1", role: "docs-updater", task: "update docs" });
  await call("recordApproval", { taskId: "arch1", role: "docs-updater", commit: "abcdef1", ok: true });
  const merged = await call("mergeTask", { taskId: "arch1" });
  record(
    merged === 'Task "arch1" meets the merge gate at abcdef1.',
    "architecture merge passes once every rule is satisfied",
    merged,
  );
});

test("a plan must be the plan for this task", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);
  const plan = path.join(dir, ".pi", "factory", "plan");
  fs.mkdirSync(plan, { recursive: true });
  fs.writeFileSync(path.join(plan, "other-task.md"), "# someone else's plan\n");
  await call("planVerdict", { taskId: "p2", size: "architecture", why: "migration" });

  const borrowed = await call("launchAgent", { taskId: "p2", role: "builder", task: "build" });
  record(
    borrowed === `Refused: this request is architecture-sized and has no plan for "p2". Launch the planner first. Expected ${path.join(plan, "p2.md")}.`,
    "another task's plan file does not satisfy this task",
    borrowed,
  );

  fs.writeFileSync(path.join(plan, "p2.md"), "# plan\n");
  const own = await call("launchAgent", { taskId: "p2", role: "builder", task: "build" });
  record(
    own === 'Launched builder via delegate for "p2": subagent-stub',
    "the task's own plan file unblocks the builder",
    own,
  );
});

test("setStatus only records a commit the repo knows", async () => {
  const dir = workspace();
  const { call } = harness(dir, { bashResult: repoWithCommits("abcdef1", "fedcba9") });
  await call("planVerdict", { taskId: "c1", size: "small", why: "typo" });
  await call("setStatus", { taskId: "c1", status: "reviewing", commit: "abcdef1" });

  const refused = await call("setStatus", { taskId: "c1", status: "verifying", commit: "beef123" });
  record(
    refused === 'Refused: commit "beef123" does not exist in this repository. Task "c1" stays at abcdef1.',
    "setStatus refuses a commit the repo does not know",
    refused,
  );
  const unchanged = await readTaskFile(dir, "c1");
  record(
    `${unchanged.status}@${unchanged.commit}` === "reviewing@abcdef1",
    "a refused commit leaves the task's commit and status untouched",
    `${unchanged.status}@${unchanged.commit}`,
  );

  const accepted = await call("setStatus", { taskId: "c1", status: "verifying", commit: "fedcba9" });
  record(
    accepted === 'Task "c1" is now verifying.',
    "setStatus accepts a commit the repo knows",
    accepted,
  );
  const moved = await readTaskFile(dir, "c1");
  record(moved.commit === "fedcba9", "the known commit is recorded", moved.commit);
});

test("task state survives a closed store and a fresh module load", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const first = harness(dir);
  await first.call("planVerdict", { taskId: "per1", size: "small", why: "restart" });
  await first.call("setStatus", { taskId: "per1", status: "reviewing", commit: "abcdef1" });

  const saved = await readTaskFile(dir, "per1");
  record(
    saved.size === "small" && saved.commit === "abcdef1",
    "task state is committed to the durable ledger",
    JSON.stringify(saved),
  );

  // The old JSON tree is a leftover, never a source: it is neither read nor rewritten.
  fs.mkdirSync(path.join(dir, ".pi", "factory", "tasks"), { recursive: true });
  const legacyPath = path.join(dir, ".pi", "factory", "tasks", "legacy.json");
  fs.writeFileSync(legacyPath, JSON.stringify({ status: "reviewing", approvals: [], dispatched: [] }));
  const legacyBytes = fs.readFileSync(legacyPath, "utf8");

  await first.emit("session_shutdown", {});
  const secondModule = await freshModule();
  const second = harness(dir, {}, secondModule);
  const gate = await second.call("canMerge", { taskId: "per1" });
  record(gate === 'Task "per1" never dispatched a builder (dispatched: none). Next: launchAgent("per1","builder").', "a fresh module load reads the task back", gate);
  const bad = await second.call("canMerge", { taskId: "legacy" });
  record(bad === 'Unknown task "legacy" (dispatched: none). Next: ensureWorktree("legacy"), then planVerdict("legacy","small"|"architecture",why).', "an old task JSON file is invisible, not imported", bad);
  record(fs.readFileSync(legacyPath, "utf8") === legacyBytes, "the old task JSON file is never rewritten", "legacy file changed");
  const reopened = await readTaskFile(dir, "per1", secondModule);
  record(reopened.status === "reviewing" && reopened.commit === "abcdef1", "the reopened ledger still has the task", JSON.stringify(reopened));
});

test("no mutating tool writes a JSON task tree", async () => {
  const dir = workspace();
  fakeVerify(dir);
  withCheck(dir);
  const { call } = harness(dir, { bashResult: laneStub(new Set(), { check: checkStub({ commit: "abcdef1" }) }) });

  await call("ensureWorktree", { taskId: "json0" });
  await call("planVerdict", { taskId: "json0", size: "small", why: "durable only" });
  for (const role of ["builder", "verifier", "reviewer"]) await call("launchAgent", { taskId: "json0", role, task: "do" });
  await call("setStatus", { taskId: "json0", status: "reviewing", commit: "abcdef1" });
  await call("runCheck", { taskId: "json0" });
  await call("recordApproval", { taskId: "json0", role: "reviewer", commit: "abcdef1", ok: true });
  await call("recordApproval", { taskId: "json0", role: "verifier", commit: "abcdef1", ok: true });
  await call("canMerge", { taskId: "json0" });
  await call("mergeTask", { taskId: "json0" });
  await call("cleanupTask", { taskId: "json0" });
  await call("requestHuman", {
    taskId: "json0",
    question: "Ship it?",
    context: "probe",
    urgency: "low",
    format: "yes_no",
    answer: undefined,
  });
  await call("doneForNow", { taskId: "json0", summary: "parked" });

  record(
    !fs.existsSync(path.join(dir, ".pi", "factory", "tasks")),
    "no tool creates the old JSON task tree",
    "tasks dir exists",
  );
  const jsonFiles = [];
  const walk = (at) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".json")) jsonFiles.push(full);
    }
  };
  walk(path.join(dir, ".pi", "factory"));
  record(jsonFiles.length === 0, "no task JSON file exists anywhere under .pi/factory", jsonFiles.join(","));
  record(fs.existsSync(path.join(dir, ".pi", "factory", "durable", "factory.sqlite")), "the durable store exists instead", "no store");
  const ledger = await readLedgerFile(dir);
  record(Object.keys(ledger.tasks).includes("json0"), "the task lives in the ledger", JSON.stringify(Object.keys(ledger.tasks)));
});

test("each factory task owns a durable task that settles with it", async () => {
  const dir = workspace();
  fakeVerify(dir);
  withCheck(dir);
  const { call } = harness(dir, { bashResult: checkStub({ commit: "abcdef1" }) });
  await call("planVerdict", { taskId: "anch1", size: "small", why: "anchor probe" });
  const live = await waitForAnchor(dir, "anch1", "sleeping");
  record(live.status === "sleeping", "a live factory task has a live durable anchor", JSON.stringify(live.status));
  record(typeof live.id === "number", "the ledger records the anchor task id", JSON.stringify(live.id));

  for (const role of ["builder", "verifier", "reviewer"]) await call("launchAgent", { taskId: "anch1", role, task: "do" });
  // A planner is never approved, so it is still live when the task merges: the merge must close it.
  await call("launchAgent", { taskId: "anch1", role: "planner", task: "plan" });
  await call("setStatus", { taskId: "anch1", status: "reviewing", commit: "abcdef1" });
  await call("runCheck", { taskId: "anch1" });
  await call("recordApproval", { taskId: "anch1", role: "reviewer", commit: "abcdef1", ok: true });
  await call("recordApproval", { taskId: "anch1", role: "verifier", commit: "abcdef1", ok: true });
  await call("mergeTask", { taskId: "anch1" });
  const settled = await waitForAnchor(dir, "anch1", "terminal");
  record(settled.status === "terminal", "merging the factory task settles its anchor", JSON.stringify(settled.state));
  record(
    settled.state?.outcome?.status === "completed" && settled.state?.outcome?.result?.status === "merged",
    "the settled anchor records the status it settled at",
    JSON.stringify(settled.state?.outcome),
  );
  const mergedPlanner = await waitForRoleSession(dir, "anch1", "planner");
  record(
    mergedPlanner?.status === "terminal" &&
      mergedPlanner.state?.outcome?.status === "completed" &&
      mergedPlanner.state?.outcome?.result?.role === "planner" &&
      mergedPlanner.state?.outcome?.result?.ok === null &&
      mergedPlanner.state?.outcome?.result?.commit === null,
    "merging closes a still-live role session without a verdict it never rendered",
    JSON.stringify(mergedPlanner?.state?.outcome),
  );

  // Abandonment settles too, and a task moved back out of a terminal status gets a new anchor.
  await call("planVerdict", { taskId: "anch2", size: "small", why: "anchor probe" });
  await call("launchAgent", { taskId: "anch2", role: "reviewer", task: "review" });
  await call("setStatus", { taskId: "anch2", status: "abandoned" });
  const abandoned = await waitForAnchor(dir, "anch2", "terminal");
  record(
    abandoned.state?.outcome?.result?.status === "abandoned",
    "abandoning the factory task settles its anchor",
    JSON.stringify(abandoned.state?.outcome),
  );
  const abandonedRole = await waitForRoleSession(dir, "anch2", "reviewer");
  record(
    abandonedRole?.status === "terminal" &&
      abandonedRole.state?.outcome?.status === "aborted" &&
      abandonedRole.state?.outcome?.reason === "task abandoned",
    "abandoning closes a live role session as aborted with the reason",
    JSON.stringify(abandonedRole?.state?.outcome),
  );
  await call("setStatus", { taskId: "anch2", status: "running" });
  const revived = await waitForAnchor(dir, "anch2", "sleeping");
  record(revived.id !== abandoned.id, "a resurrected task gets a fresh anchor", `${abandoned.id} -> ${revived.id}`);
});

test("the store reopens in a second process with the same task, approvals and check", async () => {
  const dir = workspace();
  fakeVerify(dir);
  withCheck(dir);
  const { call } = harness(dir, { bashResult: checkStub({ commit: "abcdef1" }) });
  await call("planVerdict", { taskId: "s2p", size: "small", why: "second process" });
  for (const role of ["builder", "verifier", "reviewer"]) await call("launchAgent", { taskId: "s2p", role, task: "do" });
  await call("setStatus", { taskId: "s2p", status: "reviewing", commit: "abcdef1" });
  await call("runCheck", { taskId: "s2p" });
  await call("recordApproval", { taskId: "s2p", role: "reviewer", commit: "abcdef1", ok: true });
  await call("recordApproval", { taskId: "s2p", role: "verifier", commit: "abcdef1", ok: true });
  // A second process resumes before it reads; leave it no live task to claim or it contends for
  // the writer lock (see the report's finding). All sessions parked or terminal means quiet.
  const quiet = await waitForSessionsQuiet(dir, "s2p");
  record(
    quiet.length === 3 && quiet.every((session) => session.status === "sleeping" || session.status === "terminal"),
    "all role sessions are parked or terminal before the second process opens the store",
    JSON.stringify(quiet.map((session) => `${session.role}:${session.status}`)),
  );

  const res = spawnSync(process.execPath, [PROBE, "read", dir, "s2p"], { encoding: "utf8", env: cleanEnv() });
  record(res.status === 0, "the second process reads the store and exits cleanly", res.stderr || `status ${res.status}`);
  const out = parseJson(String(res.stdout).trim().split("\n").at(-1) || "{}", "second-process stdout");
  record(
    out.sessions?.length === 3 &&
      out.sessions.every((session) => session.kind === "factory.role") &&
      out.sessions.map((session) => session.role).join(",") === "builder,verifier,reviewer",
    "the second process sees every role session and its factory.role task",
    JSON.stringify(out.sessions?.map((session) => ({ role: session.role, kind: session.kind, status: session.status }))),
  );
  const reopenedReviewer = out.sessions?.find((session) => session.role === "reviewer");
  record(
    reopenedReviewer?.status === "terminal" &&
      reopenedReviewer.state?.outcome?.result?.role === "reviewer" &&
      reopenedReviewer.state?.outcome?.result?.commit === "abcdef1" &&
      reopenedReviewer.state?.outcome?.result?.ok === true,
    "the approved role session is terminal with its receipt in the second process",
    JSON.stringify(reopenedReviewer?.state?.outcome),
  );
  record(
    out.task?.status === "reviewing" && out.task?.commit === "abcdef1" && out.task?.size === "small",
    "the second process sees the same task, status, size, and commit",
    JSON.stringify(out.task && { status: out.task.status, commit: out.task.commit, size: out.task.size }),
  );
  record(
    out.task?.approvals?.length === 2 &&
      out.task.approvals.every((approval) => approval.commit === "abcdef1" && approval.ok === true),
    "the second process sees both approvals on the exact commit",
    JSON.stringify(out.task?.approvals),
  );
  record(
    out.task?.approvals?.every((approval) => typeof approval.sessionTaskId === "number"),
    "the second process sees each approval's session receipt id",
    JSON.stringify(out.task?.approvals),
  );
  const receipts = new Map((out.sessions ?? []).map((session) => [session.taskId, session]));
  record(
    out.task?.approvals?.every((approval) => {
      const session = receipts.get(approval.sessionTaskId);
      return (
        session?.status === "terminal" &&
        session.state?.outcome?.status === "completed" &&
        session.state?.outcome?.result?.role === approval.role &&
        session.state?.outcome?.result?.commit === approval.commit &&
        session.state?.outcome?.result?.ok === approval.ok
      );
    }),
    "the second process re-derives each approval from its terminal session receipt",
    JSON.stringify(out.task?.approvals),
  );
  record(
    out.task?.check?.ok === true && out.task?.check?.commit === "abcdef1" && out.task?.check?.cwd === dir,
    "the second process sees the passing check, its commit, and its cwd",
    JSON.stringify(out.task?.check),
  );
});

test("a crash after a commit reopens intact", async () => {
  const dir = workspace();
  const crash = spawnSync(process.execPath, [PROBE, "write", dir, "crash1"], { encoding: "utf8", env: cleanEnv() });
  record(crash.status === 0, "the crashing writer commits and exits without close", crash.stderr || `status ${crash.status}`);
  const written = parseJson(String(crash.stdout).trim().split("\n").at(-1) || "{}", "crash writer stdout");
  record(written.task?.status === "reviewing" && written.eventCount === 1, "the writer committed the task and its event", JSON.stringify(written.task?.status));

  const read = spawnSync(process.execPath, [PROBE, "read", dir, "crash1"], { encoding: "utf8", env: cleanEnv() });
  record(read.status === 0, "a later process reopens the crashed store", read.stderr || `status ${read.status}`);
  const out = parseJson(String(read.stdout).trim().split("\n").at(-1) || "{}", "reopen reader stdout");
  record(
    out.task?.status === "reviewing" && out.task?.commit === "abcdef1" && out.task?.why === "durable probe",
    "the committed task is intact after the crash",
    JSON.stringify(out.task && { status: out.task.status, commit: out.task.commit, why: out.task.why }),
  );
  record(
    out.task?.approvals?.length === 2 && out.task?.check?.ok === true,
    "the approvals and the check survived the crash",
    JSON.stringify({ approvals: out.task?.approvals, check: out.task?.check?.ok }),
  );
  record(
    out.events?.length === 1 && out.events[0]?.kind === "reviewing",
    "the ledger event survived the crash",
    JSON.stringify(out.events),
  );
  record(typeof out.task?.anchorTaskId === "number", "the durable anchor task id survived the crash", JSON.stringify(out.task?.anchorTaskId));
});

test("the behavioural gate proves providerless planVerdict and canMerge on the real store", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const durable = durableOf(mod);
  // Providerless is a property of the runtime the tools open, and the ambient environment must
  // not be able to supply a provider either. The catalog is already empty by construction
  // (createModels() registers nothing), so this strip only covers the keys a resolver could still
  // read: variables ending in API_KEY, BASE_URL, BEDROCK, or VERTEX, and anything carrying an
  // AWS_, AZURE_OPENAI_, or GEMINI_ prefix. The environment comes back after the open and calls.
  const providerKeys = Object.keys(process.env).filter(
    (key) => /(^|_)(API_KEY|BASE_URL|BEDROCK|VERTEX)$/.test(key) || /^(AWS|AZURE_OPENAI|GEMINI)_/.test(key),
  );
  const saved = new Map(providerKeys.map((key) => [key, process.env[key]]));
  for (const key of providerKeys) delete process.env[key];
  try {
    const store = await durable.storeFor(dir);
    const models = store.runtime.models;
    record(
      models.getProviders().length === 0,
      "the opened runtime's model catalog has zero providers",
      models.getProviders().map((provider) => provider.id).join(",") || "(none)",
    );
    record(models.getModels().length === 0, "the opened runtime's model catalog has zero models", String(models.getModels().length));
    record(!models.getProvider("anthropic"), "no provider resolves by id either", String(models.getProvider("anthropic")));

    const { call } = harness(dir);
    const verdict = await call("planVerdict", { taskId: "np1", size: "small", why: "providerless gate probe" });
    record(
      verdict === 'Recorded size verdict "small" for "np1" at event-1: providerless gate probe',
      "planVerdict records the size through the providerless store",
      verdict,
    );
    await call("launchAgent", { taskId: "np1", role: "builder", task: "build" });
    await call("setStatus", { taskId: "np1", status: "reviewing", commit: "abcdef1" });
    const gate = await call("canMerge", { taskId: "np1" });
    record(
      gate.includes('Task "np1" lacks reviewer approval (dispatched: builder)') && gate.includes('Next: launchAgent("np1","reviewer")'),
      "canMerge refuses for the documented missing approval with zero providers",
      gate,
    );
    record(
      models.getProviders().length === 0 && models.getModels().length === 0,
      "the store is still providerless after both calls",
      `${models.getProviders().length}/${models.getModels().length}`,
    );
  } finally {
    for (const [key, value] of saved) process.env[key] = value;
  }
});

test("missing pi-durable fails closed with the install line", async () => {
  const dir = workspace();
  fakeVerify(dir);
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "factory.json"), '{"scopeDir":"."}\n');
  const withoutDurable = await freshModuleWithoutDurable();
  const { call, run, notices } = harness(dir, { hasUI: true }, withoutDurable);

  const out = await call("planVerdict", { taskId: "nod1", size: "small", why: "no durable" });
  record(
    out.includes("Durable store unavailable") && out.includes("npm install @earendil-works/pi-durable@1.6.0"),
    "a tool reports the install line when pi-durable is missing",
    out,
  );
  record(
    out.includes("never falls back to JSON task files"),
    "the install line says there is no JSON fallback",
    out,
  );
  const gate = await call("canMerge", { taskId: "nod1" });
  record(
    gate.includes("Durable store unavailable"),
    "a read tool fails closed with the same install line",
    gate,
  );
  await run("factory", "tasks");
  record(
    notices.some((n) => n.includes("Durable store unavailable")),
    "the task listing reports the install line too",
    JSON.stringify(notices),
  );
  record(!fs.existsSync(path.join(dir, ".pi", "factory", "tasks")), "no JSON task tree is created as a fallback", "tasks dir exists");
  record(!fs.existsSync(path.join(dir, ".pi", "factory", "durable")), "no durable store directory is left behind", "store dir exists");
});

test("merge gate needs both approvals on one commit", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "m1", size: "small", why: "two file change" });
  await call("launchAgent", { taskId: "m1", role: "builder", task: "build" });
  await call("launchAgent", { taskId: "m1", role: "verifier", task: "verify" });
  await call("launchAgent", { taskId: "m1", role: "reviewer", task: "review" });
  await call("setStatus", { taskId: "m1", status: "reviewing", commit: "abcdef1" });

  const review = await call("recordApproval", { taskId: "m1", role: "reviewer", commit: "abcdef1", ok: true });
  record(review.includes("Recorded reviewer approval"), "reviewer approval recorded", review);

  const blocked = await call("mergeTask", { taskId: "m1" });
  record(blocked.includes("lacks verifier approval"), "merge blocked without the verifier", blocked);

  const stale = await call("recordApproval", { taskId: "m1", role: "verifier", commit: "1234567", ok: true });
  record(stale.includes("Recorded verifier approval"), "verifier approval recorded on another commit", stale);

  const refused = await call("mergeTask", { taskId: "m1" });
  record(refused.includes("verifier approval is stale"), "stale verifier approval blocks the merge", refused);

  // The first verifier session produced the stale verdict, so the new commit needs a new run.
  await call("launchAgent", { taskId: "m1", role: "verifier", task: "verify the merge commit" });
  await call("recordApproval", { taskId: "m1", role: "verifier", commit: "abcdef1", ok: true });
  const merged = await call("mergeTask", { taskId: "m1" });
  record(merged.includes("meets the merge gate at abcdef1"), "merge passes on the exact commit", merged);

  const after = await call("canMerge", { taskId: "m1" });
  record(after.includes("already merged"), "task is merged afterwards", after);
});

test("a merge is refused when the commit never reached the base branch", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir, {
    bashResult: (command) =>
      command.includes("merge-base --is-ancestor") ? "MISSING:master" : defaultBashResult(command),
  });
  await call("planVerdict", { taskId: "base1", size: "small", why: "one file" });
  await call("launchAgent", { taskId: "base1", role: "builder", task: "build" });
  await call("launchAgent", { taskId: "base1", role: "verifier", task: "verify" });
  await call("launchAgent", { taskId: "base1", role: "reviewer", task: "review" });
  await call("setStatus", { taskId: "base1", status: "reviewing", commit: "abcdef1" });
  await call("recordApproval", { taskId: "base1", role: "reviewer", commit: "abcdef1", ok: true });
  await call("recordApproval", { taskId: "base1", role: "verifier", commit: "abcdef1", ok: true });

  const refused = await call("mergeTask", { taskId: "base1" });
  record(
    refused.startsWith("Refused: abcdef1 is not on master."),
    "merge refused while the commit is off the base branch",
    refused,
  );
  const stillOpen = await call("canMerge", { taskId: "base1" });
  record(
    stillOpen === 'Task "base1" meets the merge gate at abcdef1.',
    "refused merge leaves the task unmerged",
    stillOpen,
  );
});

test("a task created before the check was configured is refused for the check", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "legacy", size: "small", why: "predates the check" });
  await call("launchAgent", { taskId: "legacy", role: "verifier", task: "verify" });
  withCheck(dir);

  const refused = await call("recordApproval", {
    taskId: "legacy",
    role: "verifier",
    commit: "abcdef1",
    ok: true,
  });
  record(
    refused.startsWith("Refused: ") && refused.includes("has no passing check at abcdef1"),
    "a task with no check yet is refused for the check, not crashed",
    refused,
  );
  record(
    JSON.stringify((await readTaskFile(dir, "legacy")).approvals) === "[]",
    "the refused verifier approval records nothing",
    JSON.stringify((await readTaskFile(dir, "legacy")).approvals),
  );
});

test("the merge gate itself re-reads the check, so an old approval cannot bypass it", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir, { bashResult: checkStub() });
  await call("planVerdict", { taskId: "bk1", size: "small", why: "predates the check" });
  await call("launchAgent", { taskId: "bk1", role: "builder", task: "build" });
  await call("launchAgent", { taskId: "bk1", role: "verifier", task: "verify" });
  await call("launchAgent", { taskId: "bk1", role: "reviewer", task: "review" });
  await call("setStatus", { taskId: "bk1", status: "reviewing", commit: "abcdef1" });

  // Approvals recorded before this scope configured a check: both land, as they did then.
  await call("recordApproval", { taskId: "bk1", role: "reviewer", commit: "abcdef1", ok: true });
  const verifier = await call("recordApproval", { taskId: "bk1", role: "verifier", commit: "abcdef1", ok: true });
  record(verifier.includes('Recorded verifier approval for "bk1"'), "an approval without a configured check still lands", verifier);

  // The check arrives afterwards; the gate itself must now refuse the task.
  withCheck(dir);
  const listed = await call("canMerge", { taskId: "bk1" });
  record(
    listed === 'Task "bk1" has no passing check at abcdef1 (dispatched: builder, verifier, reviewer). Next: runCheck("bk1"), then recordApproval("bk1","verifier",abcdef1,true).',
    "a task whose approvals predate the check is refused by the gate itself",
    listed,
  );
});

test("the task listing names the missing check", async () => {
  const dir = workspace();
  fakeVerify(dir);
  withCheck(dir);
  const { call, run, notices } = harness(dir, { bashResult: checkStub(), hasUI: true });
  await call("planVerdict", { taskId: "ls1", size: "small", why: "listing" });
  await call("launchAgent", { taskId: "ls1", role: "builder", task: "build" });
  await call("launchAgent", { taskId: "ls1", role: "verifier", task: "verify" });
  await call("launchAgent", { taskId: "ls1", role: "reviewer", task: "review" });
  await call("setStatus", { taskId: "ls1", status: "reviewing", commit: "abcdef1" });
  await call("recordApproval", { taskId: "ls1", role: "reviewer", commit: "abcdef1", ok: true });

  // A merged task is built through the tools: closed tasks advertise nothing missing.
  await call("planVerdict", { taskId: "ls0", size: "small", why: "listing the closed one" });
  await call("launchAgent", { taskId: "ls0", role: "builder", task: "build" });
  await call("launchAgent", { taskId: "ls0", role: "verifier", task: "verify" });
  await call("launchAgent", { taskId: "ls0", role: "reviewer", task: "review" });
  await call("setStatus", { taskId: "ls0", status: "reviewing", commit: "abcdef1" });
  await call("runCheck", { taskId: "ls0" });
  await call("recordApproval", { taskId: "ls0", role: "reviewer", commit: "abcdef1", ok: true });
  await call("recordApproval", { taskId: "ls0", role: "verifier", commit: "abcdef1", ok: true });
  await call("mergeTask", { taskId: "ls0" });

  const before = JSON.stringify(await readLedgerFile(dir));
  await run("factory", "tasks");
  record(
    notices.includes("ls0: merged, small, abcdef1, dispatched: builder, verifier, reviewer, closed, base master"),
    "a merged task advertises nothing missing",
    JSON.stringify(notices),
  );
  record(
    notices.includes("ls1: reviewing, small, abcdef1, dispatched: builder, verifier, reviewer, missing: verifier, check"),
    "the listing agrees with the gate about a missing check",
    JSON.stringify(notices),
  );
  record(JSON.stringify(await readLedgerFile(dir)) === before, "listing tasks writes nothing", "ledger changed");
});

test("a host without the bash tool says the check did not run", async () => {
  const dir = workspace();
  fakeVerify(dir);
  withCheck(dir);
  const { call } = harness(dir, { bashResult: "Tool bash not found", bashError: true });
  await call("planVerdict", { taskId: "nb1", size: "small", why: "no bash tool" });
  const out = await call("runCheck", { taskId: "nb1" });
  record(
    out === "Check did not run: Tool bash not found. Nothing recorded.",
    "a missing bash tool is reported as a check that did not run",
    out,
  );
  record(
    (await readTaskFile(dir, "nb1")).check == null,
    "nothing is recorded when the check could not run",
    JSON.stringify((await readTaskFile(dir, "nb1")).check),
  );
});

test("merged only comes from mergeTask", async () => {
  const dir = workspace();
  const { call } = harness(dir);
  await call("launchAgent", { taskId: "s1", role: "head", task: "seed" });
  const refused = await call("setStatus", { taskId: "s1", status: "merged" });
  record(refused.includes("merged comes from mergeTask"), "setStatus refuses merged", refused);
  const gate = await call("canMerge", { taskId: "s1" });
  record(!gate.includes("meets the merge gate"), "refused setStatus left the task unmerged", gate);
});

test("approval rejects a non-commit", async () => {
  const dir = workspace();
  const { call } = harness(dir);
  await call("launchAgent", { taskId: "a1", role: "head", task: "seed" });
  const refused = await call("recordApproval", { taskId: "a1", role: "reviewer", commit: "not-a-sha", ok: true });
  record(refused.toLowerCase().includes("commit"), "non-hex commit refused", refused);
});

test("human contact retries then escalates", async () => {
  const dir = workspace();
  const { call } = harness(dir);
  await call("launchAgent", { taskId: "h1", role: "head", task: "seed" });
  const ask = { taskId: "h1", question: "Ship it?", context: "one-way door", urgency: "high", format: "yes_no" };

  const pending = await call("requestHuman", ask);
  record(pending.includes("Human input requested"), "human request opened with a format hint", pending);

  const first = await call("requestHuman", { ...ask, answer: "maybe" });
  record(first.includes("attempt 1 of 3"), "malformed answer retried once", first);

  await call("requestHuman", { ...ask, answer: "perhaps" });
  const escalated = await call("requestHuman", { ...ask, answer: "idk" });
  record(escalated.includes("Escalated"), "third malformed answer escalates", escalated);

  const cleared = await call("requestHuman", { ...ask, answer: "yes" });
  record(cleared.includes("Human answered"), "valid answer clears the request", cleared);
});

test("pause blocks merge and logs", async () => {
  const dir = workspace();
  const { call } = harness(dir);
  await call("launchAgent", { taskId: "p1", role: "head", task: "seed" });
  await call("setStatus", { taskId: "p1", status: "reviewing", commit: "aaaaaaa" });
  const paused = await call("setStatus", { taskId: "p1", status: "paused" });
  record(paused.includes("paused at event-2"), "pause reports the event bookmark", paused);

  const p1Events = (await readLedgerFile(dir)).events.filter((event) => event.taskId === "p1");
  const pausedEvent = p1Events.at(-1);
  record(
    pausedEvent?.kind === "paused" && pausedEvent?.commit === "aaaaaaa",
    "the ledger records the paused event with the commit",
    JSON.stringify(pausedEvent),
  );
  record(p1Events.length === 2, "the pause event count matches the reported bookmark", String(p1Events.length));

  const refused = await call("mergeTask", { taskId: "p1" });
  record(refused.includes("paused"), "paused task cannot merge", refused);
});

test("factory mode injects the head section", async () => {
  const dir = workspace();
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "factory.json"), '{"scopeDir":"."}\n');
  const { run, emit } = harness(dir);

  const before = { systemPromptOptions: { sections: {} } };
  await emit("before_agent_start", before);
  record(before.systemPromptOptions.sections.factory === undefined, "no section while the mode is off");

  await run("factory");
  const on = { systemPromptOptions: { sections: {} } };
  await emit("before_agent_start", on);
  const section = on.systemPromptOptions.sections.factory || "";
  record(section.includes("factory mode"), "mode on injects the head section", section.slice(0, 120));
  record(section.includes("mergeTask"), "injected section carries the merge mechanics", section.slice(0, 120));

  await run("factory", "off");
  const off = { systemPromptOptions: { sections: { factory: "stale" } } };
  await emit("before_agent_start", off);
  record(off.systemPromptOptions.sections.factory === undefined, "mode off clears the stale section");
});

test("no request text creates a plan obligation", async () => {
  const dir = workspace();
  fakeVerify(dir);
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "factory.json"), '{"scopeDir":"."}\n');
  const { run, emit, call } = harness(dir);

  await run("factory");
  await emit("input", { source: "user", text: "migrate the app to react native" });
  const planDir = path.join(dir, ".pi", "factory", "plan");
  record(
    !fs.existsSync(planDir) || fs.readdirSync(planDir).length === 0,
    "migration text writes no plan marker file",
    String(fs.existsSync(planDir)),
  );

  const refused = await call("launchAgent", { taskId: "g1", role: "builder", task: "build" });
  record(
    refused === 'Refused: task "g1" has no size verdict. Call planVerdict(taskId, "small" | "architecture", why) first.',
    "the size verdict, not a plan, is what blocks the builder",
    refused,
  );

  await emit("input", { source: "user", text: "stop factory" });
  const after = { systemPromptOptions: { sections: {} } };
  await emit("before_agent_start", after);
  record(after.systemPromptOptions.sections.factory === undefined, "deactivation phrase turns the mode off");
});

test("mode survives a session restart", async () => {
  const dir = workspace();
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "factory.json"), '{"scopeDir":"."}\n');
  const { run, emit, entries } = harness(dir);
  await run("factory");
  record(entries.some((e) => e.customType === "factory-mode" && e.data.mode === "on"), "mode is persisted as a session entry");
  await emit("session_start", {});
  const restarted = { systemPromptOptions: { sections: {} } };
  await emit("before_agent_start", restarted);
  record(
    String(restarted.systemPromptOptions.sections.factory || "").includes("factory mode"),
    "mode is restored on session start",
  );
});

test("launch carries the role brief to a registered agent", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call, subagentCalls } = harness(dir);
  await call("planVerdict", { taskId: "r1", size: "small", why: "shell change" });
  const out = await call("launchAgent", { taskId: "r1", role: "builder", task: "build the shell" });
  record(out.includes("via delegate"), "launch names the subagent it used", out);

  const sent = subagentCalls.at(-1);
  record(sent.args.agent === "delegate", "launches through a registered agent, not the role name", String(sent.args.agent));
  record(sent.args.task.includes("# Builder"), "task carries the builder role brief", sent.args.task.slice(0, 60));
  record(sent.args.task.includes("Assignment: build the shell"), "task carries the assignment", sent.args.task.slice(-60));
  record(sent.args.async === false, "launch runs in the foreground", String(sent.args.async));
  record(out.includes("subagent-stub"), "launch returns the child text, read from outcome.result", out);

  await call("planVerdict", { taskId: "r2", size: "small", why: "handoff probe" });
  const failed = await call("launchAgent", { taskId: "r2", role: "builder", task: "MAKE-IT-FAIL" });
  record(!failed.includes("no text result"), "a failing child reports its message, not emptiness", failed);
  record(failed.includes("directly with the subagent tool"), "nested failure hands off a direct launch", failed.slice(0, 120));
  record(failed.includes("Assignment: MAKE-IT-FAIL"), "handoff carries the composed role brief", failed.slice(-120));
  const skillNote = failed.match(/subagent tool: agent="delegate", async=false, (options=\{"skill":\[[^\]]*\]\})/)?.[1] ?? "(missing)";
  record(skillNote === 'options={"skill":["reuse-first","model-the-domain","diagnose-fix","prototype-variants"]}', "handoff tells the head the exact options.skill value to pass", skillNote);

  const handedOff = await readTaskFile(dir, "r2");
  record(
    handedOff.sessions.length === 1 &&
      handedOff.sessions[0].role === "builder" &&
      handedOff.sessions[0].launch === "handoff",
    "a handoff launch still records the role session",
    JSON.stringify(handedOff.sessions),
  );
});

test("a known launch failure is reported, not retried", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call, subagentCalls } = harness(dir);
  await call("planVerdict", { taskId: "k1", size: "small", why: "probe" });
  const first = await call("launchAgent", { taskId: "k1", role: "builder", task: "MAKE-IT-FAIL" });
  record(first.includes("Directly with the subagent tool") || first.includes("directly with the subagent tool"), "the first failure still hands off a direct launch", first.slice(0, 120));
  record(first.includes("Dispatch RECORDED for builder"), "the first failure still records the role session", first.slice(-260));

  const attempts = subagentCalls.filter((c) => c.name === "subagent").length;
  const second = await call("launchAgent", { taskId: "k1", role: "verifier", task: "verify" });
  record(
    second.includes("Dispatch RECORDED for verifier"),
    "a later launch in the same scope still records its role session",
    second.slice(0, 80),
  );
  record(
    second.includes("directly with the subagent tool"),
    "a later launch still hands off a direct launch",
    second.slice(0, 120),
  );
  record(
    subagentCalls.filter((c) => c.name === "subagent").length === attempts,
    "the latched launch never retries the nested path",
    String(subagentCalls.length),
  );
});

test("the head section carries the head brief and task zero", async () => {
  const dir = workspace();
  fakeRepo(dir);
  const { run, emit } = harness(dir);
  await run("setup-factory");

  const zero = path.join(dir, ".pi", "factory", "task-zero.md");
  record(fs.existsSync(zero), "setup writes the task-zero brief to a file", String(fs.existsSync(zero)));

  const on = { systemPromptOptions: { sections: {} } };
  await emit("before_agent_start", on);
  const section = String(on.systemPromptOptions.sections.factory ?? "");
  record(section.includes("You are the factory head."), "the head brief reaches the head section", section.slice(0, 120));
  record(
    section.includes("Generate the project verification skill before anything else"),
    "the task-zero brief rides in the section",
    section.slice(0, 120),
  );
  record(
    section.includes('planVerdict(taskId, "small" | "architecture", why)'),
    "the section states the verdict rule",
    section.slice(0, 200),
  );
  record(
    section.includes("A role's approval only counts after you dispatched that role."),
    "the section states the dispatch rule",
    section.slice(0, 200),
  );

  fakeVerify(dir);
  const later = { systemPromptOptions: { sections: {} } };
  await emit("before_agent_start", later);
  record(!fs.existsSync(zero), "the task-zero brief is deleted once a verify skill exists", String(fs.existsSync(zero)));
  record(
    !String(later.systemPromptOptions.sections.factory ?? "").includes("Generate the project verification skill"),
    "the section drops the finished brief",
  );
});

test("setup without a UI records the full flow", async () => {
  const dir = workspace();
  fakeRepo(dir);
  const { run } = harness(dir);
  await run("setup-factory");

  const config = readConfig(dir);
  record(
    JSON.stringify(config.flow?.roles) === JSON.stringify(["builder", "verifier", "reviewer", "planner", "docs-updater", "evaluator"]),
    "no-UI setup writes the full proposed flow",
    JSON.stringify(config.flow?.roles),
  );
  record(
    JSON.stringify(config.flow?.optional) === JSON.stringify(["planner", "docs-updater", "evaluator"]),
    "the flow records the optional roles it opted into",
    JSON.stringify(config.flow?.optional),
  );
  record(
    config.scopeDir === dir &&
      JSON.stringify(config.agents) === JSON.stringify(["head", "builder", "verifier", "reviewer", "planner", "docs-updater", "evaluator"]),
    "setup keeps scopeDir and agents",
    JSON.stringify({ scopeDir: config.scopeDir, agents: config.agents }),
  );
});

test("declining the full flow records minimal", async () => {
  const dir = workspace();
  fakeRepo(dir);
  const { run } = harness(dir, { hasUI: true, confirm: false, select: "minimal" });
  await run("setup-factory");

  const config = readConfig(dir);
  record(
    JSON.stringify(config.flow?.roles) === JSON.stringify(["builder", "verifier", "reviewer"]),
    "choosing minimal writes builder, verifier, and reviewer",
    JSON.stringify(config.flow?.roles),
  );
  record(
    JSON.stringify(config.flow?.optional) === "[]",
    "minimal opts out of optional roles",
    JSON.stringify(config.flow?.optional),
  );
});

test("setup messages the session instead of replacing it", async () => {
  const dir = workspace();
  fakeRepo(dir);
  const { run, piCalls } = harness(dir, { hasUI: true, confirm: true });
  await run("setup-factory");

  record(
    piCalls.sendUserMessage.length === 0,
    "setup never calls pi.sendUserMessage",
    JSON.stringify(piCalls.sendUserMessage),
  );
  record(
    piCalls.sendMessage.length === 1,
    "setup does call pi.sendMessage once",
    JSON.stringify(piCalls.sendMessage.length),
  );
});

test("the head section names the agreed roles", async () => {
  const dir = workspace();
  fakeRepo(dir);
  const { run, emit } = harness(dir);
  await run("setup-factory");
  const config = readConfig(dir);

  const on = { systemPromptOptions: { sections: {} } };
  await emit("before_agent_start", on);
  const section = String(on.systemPromptOptions.sections.factory ?? "");
  record(
    section.includes(`Agreed roles for this repo: ${config.flow.roles.join(", ")}`),
    "head section names the roles written to config",
    section.slice(0, 300),
  );
  record(
    section.includes("override per request"),
    "head section says the human can override per request",
    section.slice(0, 300),
  );
});

test("cleanup and the head section promise nothing they do not do", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call, run, emit, tools } = harness(dir);
  record(!tools.has("sendMessage"), "sendMessage is not a registered tool", [...tools.keys()].join(","));

  await call("planVerdict", { taskId: "c1", size: "small", why: "cleanup" });
  await call("launchAgent", { taskId: "c1", role: "builder", task: "build" });
  const cleaned = await call("cleanupTask", { taskId: "c1", worktree: "/tmp/wt-c1" });
  record(!cleaned.includes("Released agent"), "cleanup releases no agent handle", cleaned);
  record(cleaned.includes('Task "c1" resources released; it is still running.'), "cleanup is resource-only and keeps the status", cleaned);

  fs.writeFileSync(path.join(dir, ".pi", "factory.json"), '{"scopeDir":"."}\n');
  await run("factory");
  const on = { systemPromptOptions: { sections: {} } };
  await emit("before_agent_start", on);
  const section = String(on.systemPromptOptions.sections.factory ?? "");
  record(!section.includes("sendMessage"), "the head section stops promising sendMessage", section.slice(0, 200));
  record(section.includes("converse in context"), "the head brief says agents converse in context", section.slice(0, 200));
});

test("doneForNow returns the summary it was given", async () => {
  const dir = workspace();
  const { call } = harness(dir);
  await call("launchAgent", { taskId: "d1", role: "head", task: "seed" });
  const out = await call("doneForNow", { taskId: "d1", summary: "wrote the parser; next is the CLI flag" });
  record(
    out ===
      'Task "d1" parked at event-1. Summary: wrote the parser; next is the CLI flag Resume: setStatus running, then continue at the next step.',
    "doneForNow echoes the summary it was given",
    out,
  );
});

test("factory tasks lists what each task still needs", async () => {
  const dir = workspace();
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "factory.json"), '{"scopeDir":"."}\n');
  fakeVerify(dir);
  const { call, run, notices } = harness(dir, {
    hasUI: true,
    bashResult: laneStub(new Set(), { check: checkStub({ commit: "abcdef1234" }) }),
  });

  // empty1: a lane opened and nothing else, so no verdict, no commit, no dispatch.
  await call("ensureWorktree", { taskId: "empty1" });
  const emptyLane = path.join(dir, ".pi", "factory", "worktrees", "empty1");
  fs.mkdirSync(emptyLane, { recursive: true });
  // arch1: architecture-sized with every approval but the docs one.
  await call("planVerdict", { taskId: "arch1", size: "architecture", why: "listing" });
  const plan = path.join(dir, ".pi", "factory", "plan");
  fs.mkdirSync(plan, { recursive: true });
  fs.writeFileSync(path.join(plan, "arch1.md"), "# plan\n");
  for (const role of ["builder", "verifier", "reviewer"]) await call("launchAgent", { taskId: "arch1", role, task: "do" });
  await call("setStatus", { taskId: "arch1", status: "reviewing", commit: "abcdef1234" });
  await call("recordApproval", { taskId: "arch1", role: "reviewer", commit: "abcdef1234", ok: true });
  await call("recordApproval", { taskId: "arch1", role: "verifier", commit: "abcdef1234", ok: true });
  // done1: every approval covers the commit, so the listing owes none.
  await call("planVerdict", { taskId: "done1", size: "small", why: "listing" });
  for (const role of ["builder", "verifier", "reviewer"]) await call("launchAgent", { taskId: "done1", role, task: "do" });
  await call("setStatus", { taskId: "done1", status: "reviewing", commit: "fedcba9876" });
  await call("recordApproval", { taskId: "done1", role: "reviewer", commit: "fedcba9876", ok: true });
  await call("recordApproval", { taskId: "done1", role: "verifier", commit: "fedcba9876", ok: true });

  const before = JSON.stringify(await readLedgerFile(dir));
  await run("factory", "tasks");

  record(
    notices.includes(
      `empty1: running, no verdict, no commit, dispatched: none, missing: reviewer, verifier, lane present at ${emptyLane}, base master`,
    ),
    "a new task lists both missing approvals",
    JSON.stringify(notices),
  );
  record(
    notices.includes("arch1: reviewing, architecture, abcdef1, dispatched: builder, verifier, reviewer, missing: docs-updater"),
    "architecture-sized work also owes the docs approval",
    JSON.stringify(notices),
  );
  record(
    notices.includes("done1: reviewing, small, fedcba9, dispatched: builder, verifier, reviewer, missing: none"),
    "a task whose approvals cover the commit owes none",
    JSON.stringify(notices),
  );
  record(JSON.stringify(await readLedgerFile(dir)) === before, "listing tasks writes nothing", "ledger changed");
});

test("runCheck says when no check is configured", async () => {
  const dir = workspace();
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "rc0", size: "small", why: "probe" });
  const out = await call("runCheck", { taskId: "rc0" });
  record(
    out.includes("No check configured") && out.includes("rests on the recorded role session alone"),
    "runCheck says the gate rests on the recorded role session",
    out,
  );
  record(out.includes('{"check": {"command": "npm test"}}'), "runCheck shows the exact JSON to add", out);
  const saved = await readTaskFile(dir, "rc0");
  record(saved.check === null, "a scope with no check records nothing", JSON.stringify(saved.check));
});

test("a passing check records the commit it measured", async () => {
  const dir = workspace();
  withCheck(dir);
  const { call } = harness(dir, { bashResult: checkStub({ commit: "abcdef1", code: 0 }) });
  await call("planVerdict", { taskId: "rc1", size: "small", why: "probe" });
  const out = await call("runCheck", { taskId: "rc1" });
  const saved = await readTaskFile(dir, "rc1");
  record(
    saved.check?.ok === true && saved.check?.commit === "abcdef1" && saved.check?.exitCode === 0,
    "a passing run stores ok, the commit, and the exit code",
    JSON.stringify(saved.check),
  );
  record(
    out.includes('"npm test"') && out.includes("abcdef1") && out.includes("passed"),
    "the result names the command, the short commit, and the pass",
    out,
  );
});

test("a failing check stores ok false", async () => {
  const dir = workspace();
  withCheck(dir);
  const { call } = harness(dir, { bashResult: checkStub({ code: 3, summary: "boom" }) });
  await call("planVerdict", { taskId: "rc2", size: "small", why: "probe" });
  const out = await call("runCheck", { taskId: "rc2" });
  const saved = await readTaskFile(dir, "rc2");
  record(
    saved.check?.ok === false && saved.check?.exitCode === 3,
    "a non-zero exit stores ok false with that exit code",
    JSON.stringify(saved.check),
  );
  record(out.includes("failed") && out.includes("exit 3"), "a failing run is reported as failed", out);
});

test("a dirty tree cannot prove a commit", async () => {
  const dir = workspace();
  withCheck(dir);
  const { call } = harness(dir, { bashResult: checkStub({ code: 0, dirty: true, summary: "green" }) });
  await call("planVerdict", { taskId: "rc3", size: "small", why: "probe" });
  const out = await call("runCheck", { taskId: "rc3" });
  const saved = await readTaskFile(dir, "rc3");
  record(
    saved.check?.ok === false && saved.check?.exitCode === 0,
    "an exit 0 run whose marker says dirty stores ok false",
    JSON.stringify(saved.check),
  );
  record(out.includes("tree dirty"), "a dirty run says the tree was dirty", out);
});

test("verifier approval is refused until a check passes", async () => {
  const dir = workspace();
  fakeVerify(dir);
  withCheck(dir);
  const { call } = harness(dir, { bashResult: checkStub() });
  await call("planVerdict", { taskId: "gv1", size: "small", why: "probe" });
  await call("launchAgent", { taskId: "gv1", role: "verifier", task: "verify" });
  const refused = await call("recordApproval", { taskId: "gv1", role: "verifier", commit: "abcdef1", ok: true });
  record(
    refused.includes("no passing check at abcdef1") && refused.includes('runCheck("gv1")'),
    "verifier approval refused when a check is configured and nothing ran",
    refused,
  );
  const saved = await readTaskFile(dir, "gv1");
  record(saved.approvals.length === 0, "a refused verifier approval records nothing", JSON.stringify(saved.approvals));
});

test("a check on another commit does not approve this one", async () => {
  const dir = workspace();
  fakeVerify(dir);
  withCheck(dir);
  const { call } = harness(dir, { bashResult: checkStub({ commit: "1234567" }) });
  await call("planVerdict", { taskId: "gv2", size: "small", why: "probe" });
  await call("launchAgent", { taskId: "gv2", role: "verifier", task: "verify" });
  await call("runCheck", { taskId: "gv2" });
  const refused = await call("recordApproval", { taskId: "gv2", role: "verifier", commit: "abcdef1", ok: true });
  record(refused.includes("no passing check at abcdef1"), "a passing run on another commit is not this commit", refused);
});

test("a passing check at the commit allows the verifier approval", async () => {
  const dir = workspace();
  fakeVerify(dir);
  withCheck(dir);
  const { call } = harness(dir, { bashResult: checkStub({ commit: "abcdef1" }) });
  await call("planVerdict", { taskId: "gv3", size: "small", why: "probe" });
  await call("launchAgent", { taskId: "gv3", role: "verifier", task: "verify" });
  await call("runCheck", { taskId: "gv3" });
  const ok = await call("recordApproval", { taskId: "gv3", role: "verifier", commit: "abcdef1", ok: true });
  record(
    ok === 'Recorded verifier approval for "gv3" at abcdef1: ok=true.',
    "a passing check at the same commit allows the approval",
    ok,
  );
});

test("no configured check leaves the verifier gate on the recorded role session", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "gv4", size: "small", why: "probe" });
  await call("launchAgent", { taskId: "gv4", role: "verifier", task: "verify" });
  const ok = await call("recordApproval", { taskId: "gv4", role: "verifier", commit: "abcdef1", ok: true });
  record(
    ok.includes("Recorded verifier approval") && ok.includes("rests on the recorded role session"),
    "an unchecked scope allows the approval and says it rests on the recorded role session",
    ok,
  );
});

test("a docs-updater approval ignores the check gate", async () => {
  const dir = workspace();
  withCheck(dir);
  const { call } = harness(dir);
  await call("launchAgent", { taskId: "gd1", role: "docs-updater", task: "document" });
  const docs = await call("recordApproval", { taskId: "gd1", role: "docs-updater", commit: "abcdef1", ok: true });
  record(
    docs === 'Recorded docs-updater approval for "gd1" at abcdef1: ok=true.',
    "a docs-updater approval is unaffected by a configured check that never ran",
    docs,
  );
});

test("ensureWorktree opens a lane and records it", async () => {
  const dir = workspace();
  const lanes = new Set();
  const { call } = harness(dir, { bashResult: laneStub(lanes) });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "wt1");

  const out = await call("ensureWorktree", { taskId: "wt1" });
  record(
    out === `Lane created for "wt1" at ${lane} from master on branch factory/wt1 (tip 1111111, event-1). Work there; runCheck defaults to it.`,
    "ensureWorktree opens the lane from the base branch",
    out,
  );
  const recorded = await readTaskFile(dir, "wt1");
  record(
    recorded.lane?.path === lane && recorded.lane?.branch === "factory/wt1" && recorded.lane?.state === "live",
    "the lane record carries the path, branch, and live state",
    JSON.stringify(recorded.lane),
  );
  record(
    recorded.baseBranch === "master" && recorded.lane?.baseBranch === "master" && recorded.lane?.baseCommit === "2222222222222222222222222222222222222222",
    "the base branch and base commit are recorded with the lane",
    JSON.stringify({ baseBranch: recorded.baseBranch, lane: recorded.lane }),
  );
  record(recorded.lane?.tip === "1111111111111111111111111111111111111111", "the lane tip is recorded", String(recorded.lane?.tip));
  record(!("worktreePath" in recorded), "the bare worktree path is gone from the record", JSON.stringify(Object.keys(recorded)));
  record(lanes.has(lane), "the lane is registered with git", [...lanes].join(",") || "(no lanes)");

  const before = lanes.size;
  const again = await call("ensureWorktree", { taskId: "wt1" });
  record(
    again === `Task "wt1" already has a live lane at ${lane} on branch factory/wt1 (tip 1111111, base master, event-1).`,
    "opening the same lane twice is idempotent",
    again,
  );
  record(lanes.size === 1 && lanes.size === before, "the second open registers nothing new", String(lanes.size));
});

test("role briefs carry the recorded lane", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call, subagentCalls } = harness(dir, { bashResult: laneStub(new Set()) });
  await call("ensureWorktree", { taskId: "lane1" });
  await call("planVerdict", { taskId: "lane1", size: "small", why: "lane probe" });
  await call("launchAgent", { taskId: "lane1", role: "builder", task: "build it" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "lane1");
  const sent = subagentCalls.filter((c) => c.name === "subagent").at(-1);
  record(
    sent.args.task.includes(`Task lane: do all file work inside ${lane} (branch factory/lane1).`),
    "the builder brief names the recorded lane",
    sent.args.task.slice(0, 160),
  );
  record(
    sent.args.task.includes("Do not create your own worktree."),
    "the brief forbids a second worktree",
    sent.args.task.slice(0, 160),
  );
  record(
    sent.args.cwd === lane,
    "launch passes the live lane path as top-level cwd",
    String(sent.args.cwd),
  );
});

test("runCheck defaults to the recorded lane", async () => {
  const dir = workspace();
  withCheck(dir);
  const lane = path.join(dir, ".pi", "factory", "worktrees", "rcw1");
  const { call } = harness(dir, { bashResult: laneStub(new Set(), { check: checkStub({ commit: "abcdef1" }) }) });
  await call("planVerdict", { taskId: "rcw1", size: "small", why: "lane default" });
  await call("ensureWorktree", { taskId: "rcw1" });
  fs.mkdirSync(lane, { recursive: true });

  const out = await call("runCheck", { taskId: "rcw1" });
  const saved = await readTaskFile(dir, "rcw1");
  record(
    saved.check?.cwd === lane && saved.check?.ok === true,
    "runCheck measures the recorded lane with no cwd argument",
    JSON.stringify(saved.check),
  );
  record(out.includes(`in ${lane} on`), "the result names the lane it measured", out);

  await call("runCheck", { taskId: "rcw1", cwd: dir });
  record(
    (await readTaskFile(dir, "rcw1")).check?.cwd === dir,
    "an explicit cwd still overrides the lane",
    String((await readTaskFile(dir, "rcw1")).check?.cwd),
  );
});

test("a lane that was removed externally fails honestly", async () => {
  const dir = workspace();
  withCheck(dir);
  const { call } = harness(dir, { bashResult: laneStub(new Set(), { check: checkStub() }) });
  await call("planVerdict", { taskId: "gone1", size: "small", why: "gone probe" });
  await call("ensureWorktree", { taskId: "gone1" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "gone1");

  const out = await call("runCheck", { taskId: "gone1" });
  record(
    out === `Refused: the recorded lane for "gone1" is gone at ${lane}. Re-create it with ensureWorktree("gone1"), then run the check again.`,
    "runCheck refuses instead of measuring the scope dir",
    out,
  );
  record(
    (await readTaskFile(dir, "gone1")).check == null,
    "a refused run records no check",
    JSON.stringify((await readTaskFile(dir, "gone1")).check),
  );
});

test("cleanupTask removes the recorded lane with no argument", async () => {
  const dir = workspace();
  const lanes = new Set();
  fakeVerify(dir);
  const { call, subagentCalls } = harness(dir, { bashResult: laneStub(lanes) });
  await call("ensureWorktree", { taskId: "cl1" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "cl1");

  const out = await call("cleanupTask", { taskId: "cl1" });
  const removals = subagentCalls.filter(
    (c) => c.name === "bash" && String(c.args.command).includes("worktree remove"),
  );
  record(
    removals.length === 1 && String(removals[0].args.command).includes(`worktree remove --force '${lane}'`) &&
      String(removals[0].args.command).includes(`git -C '${dir}' worktree remove`),
    "cleanup removes the recorded lane with no path argument",
    JSON.stringify(removals.map((c) => c.args.command)),
  );
  record(!lanes.has(lane), "the lane is gone from git worktree list afterwards", [...lanes].join(",") || "(no lanes)");
  record(out.includes('Task "cl1" resources released; it is still running.'), "cleanup is resource-only and keeps the status", out);

  await call("cleanupTask", { taskId: "cl2", worktree: "/tmp/legacy-wt" });
  const legacy = subagentCalls.filter(
    (c) => c.name === "bash" && String(c.args.command).includes("/tmp/legacy-wt"),
  );
  record(legacy.length === 1, "an explicit path still removes that path for a legacy task", String(legacy.length));
});

test("factory tasks shows lane presence", async () => {
  const dir = workspace();
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "factory.json"), '{"scopeDir":"."}\n');
  const { call, run, notices } = harness(dir, { hasUI: true, bashResult: laneStub(new Set()) });

  // t1's lane exists on disk; t2's lane is only recorded (removed behind the factory's back).
  await call("ensureWorktree", { taskId: "t1" });
  await call("ensureWorktree", { taskId: "t2" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "t1");
  fs.mkdirSync(lane, { recursive: true });
  await call("planVerdict", { taskId: "t1", size: "small", why: "lane probe" });
  await call("planVerdict", { taskId: "t2", size: "small", why: "lane probe" });

  await run("factory", "tasks");
  record(
    notices.some((n) => n.includes(`t1: running, small, no commit, dispatched: none, missing: reviewer, verifier, lane present at ${lane}, base master`)),
    "a live lane is listed as present",
    JSON.stringify(notices),
  );
  record(
    notices.some((n) => n.includes("t2: running, small, no commit, dispatched: none, missing: reviewer, verifier, lane missing at")),
    "a removed lane is listed as missing",
    JSON.stringify(notices),
  );
});

test("ensureWorktree refuses a hostile base", async () => {
  const dir = workspace();
  const { call } = harness(dir);
  const out = await call("ensureWorktree", { taskId: "hb1", base: "main\nrm -rf /" });
  record(out === 'Refused: invalid base "main\nrm -rf /".', "a base with a newline is refused", out);
  record(
    (await readLedgerFile(dir)).tasks.hb1 === undefined,
    "a refused lane records nothing",
    JSON.stringify((await readLedgerFile(dir)).tasks.hb1),
  );
  record(
    !fs.existsSync(path.join(dir, ".pi", "factory", "tasks")),
    "a refused lane writes no JSON task tree",
    "tasks dir exists",
  );
});

test("the lane records its base and mergeTask verifies that base", async () => {
  const dir = gitLaneRepo();
  fakeVerify(dir);
  withCheck(dir, "test -f README.md");
  runGit(dir, ["branch", "rebase/base", "main"]);
  const baseTip = runGit(dir, ["rev-parse", "main"]).trim();
  const lane = path.join(dir, ".pi", "factory", "worktrees", "basegit");
  const { call } = harness(dir, { bashResult: realBash(dir) });

  const created = await call("ensureWorktree", { taskId: "basegit", base: "rebase/base" });
  record(
    created.includes('Lane created for "basegit"') && created.includes("from rebase/base on branch factory/basegit"),
    "the lane opens from the explicit base",
    created,
  );
  const recorded = await readTaskFile(dir, "basegit");
  record(
    recorded.baseBranch === "rebase/base" &&
      recorded.lane?.baseBranch === "rebase/base" &&
      recorded.lane?.baseCommit === baseTip,
    "the task carries the base branch and the base commit",
    JSON.stringify({ base: recorded.baseBranch, lane: recorded.lane }),
  );

  const conflict = await call("ensureWorktree", { taskId: "basegit", base: "main" });
  record(
    conflict.startsWith("Refused:") && conflict.includes('is based on "rebase/base"') && conflict.includes('asked for "main"'),
    "a different explicit base is refused",
    conflict,
  );
  record(
    (await readTaskFile(dir, "basegit")).baseBranch === "rebase/base",
    "a refused base change leaves the recorded base",
    (await readTaskFile(dir, "basegit")).baseBranch,
  );

  // Build the gate the honest way: a commit in the lane, a clean check at it, and receipts.
  fs.writeFileSync(path.join(lane, "feature.txt"), "feature\n");
  runGit(lane, ["add", "-A"]);
  runGit(lane, ["commit", "-q", "-m", "feat: lane work"]);
  const laneTip = runGit(lane, ["rev-parse", "HEAD"]).trim();
  await call("planVerdict", { taskId: "basegit", size: "small", why: "base probe" });
  for (const role of ["builder", "verifier", "reviewer"])
    await call("launchAgent", { taskId: "basegit", role, task: "do" });
  await call("setStatus", { taskId: "basegit", status: "reviewing", commit: laneTip });
  const check = await call("runCheck", { taskId: "basegit" });
  record(check.includes("passed") && check.includes(`in ${lane} on`), "runCheck measures the lane branch tip", check);
  record(check.includes("tree clean"), "the lane is clean at the checked commit", check);
  await call("recordApproval", { taskId: "basegit", role: "reviewer", commit: laneTip, ok: true });
  await call("recordApproval", { taskId: "basegit", role: "verifier", commit: laneTip, ok: true });

  const gate = await call("canMerge", { taskId: "basegit" });
  record(gate === `Task "basegit" meets the merge gate at ${laneTip} on base rebase/base.`, "canMerge reports the recorded base", gate);

  const baseConflict = await call("mergeTask", { taskId: "basegit", base: "main" });
  record(
    baseConflict.startsWith("Refused:") && baseConflict.includes('is based on "rebase/base"') && baseConflict.includes('asked for "main"'),
    "mergeTask refuses an explicit base that conflicts with the record",
    baseConflict,
  );
  record(
    (await readTaskFile(dir, "basegit")).status === "reviewing",
    "the refused base conflict changes nothing",
    (await readTaskFile(dir, "basegit")).status,
  );

  const refused = await call("mergeTask", { taskId: "basegit" });
  record(
    refused.startsWith(`Refused: ${laneTip} is not on rebase/base.`) && !refused.includes(" is not on main."),
    "mergeTask checks the recorded base, not the default branch",
    refused,
  );

  runGit(dir, ["branch", "-f", "rebase/base", laneTip]);
  const merged = await call("mergeTask", { taskId: "basegit" });
  record(
    merged === `Task "basegit" meets the merge gate at ${laneTip} on base rebase/base.`,
    "the merge passes once the commit reaches the recorded base",
    merged,
  );
  const ledger = await readLedgerFile(dir);
  const mergeEvent = ledger.events.filter((event) => event.taskId === "basegit").find((event) => event.kind === "merged");
  record(
    mergeEvent?.commit === laneTip && mergeEvent?.note === "base=rebase/base",
    "the merge event records the commit and the base it verified",
    JSON.stringify(mergeEvent),
  );
  const reopened = await durableOf(await freshModule()).readTask(dir, "basegit");
  record(
    reopened?.baseBranch === "rebase/base" && reopened?.status === "merged",
    "the base and the status survive a fresh module load",
    JSON.stringify({ base: reopened?.baseBranch, status: reopened?.status }),
  );

  // After mergeTask, cleanupTask removes both the worktree and the stale local lane branch.
  const cleaned = await call("cleanupTask", { taskId: "basegit" });
  record(
    cleaned.includes('Task "basegit" merged. Resources released.'),
    "cleanup after merge reports released resources",
    cleaned,
  );
  record(!fs.existsSync(lane), "cleanup removes the merged worktree directory", String(fs.existsSync(lane)));
  const branchCheck = spawnSync("git", ["-C", dir, "show-ref", "--verify", "--quiet", "refs/heads/factory/basegit"]);
  record(
    branchCheck.status !== 0,
    "cleanup deletes the stale local lane branch after a merged task",
    `show-ref exit=${branchCheck.status}`,
  );
});

test("cleanupTask deletes a surviving remote lane branch after merge and preserves it before merge", async () => {
  // Set up a bare origin remote + working clone so we exercise the real PR/remote lifecycle:
  // push factory/<taskId> to origin, merge externally without deleting the remote branch, then
  // run mergeTask + cleanupTask. Neither local nor remote factory/<taskId> may survive.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-remote-cleanup-"));
  dirs.push(root);
  const bare = path.join(root, "origin.git");
  const dir = path.join(root, "repo");
  const merger = path.join(root, "merger");
  fs.mkdirSync(bare);
  runGit(bare, ["init", "--bare", "-q", "-b", "main"]);
  runGit(root, ["clone", "-q", bare, dir]);
  runGit(dir, ["config", "user.name", "Test Dev"]);
  runGit(dir, ["config", "user.email", "dev@example.com"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# repo\n");
  runGit(dir, ["add", "-A"]);
  runGit(dir, ["commit", "-q", "-m", "init"]);
  runGit(dir, ["push", "-q", "-u", "origin", "main"]);
  runGit(dir, ["remote", "set-head", "origin", "main"]);
  fakeVerify(dir);
  withCheck(dir, "test -f README.md");
  const { call } = harness(dir, { bashResult: realBash(dir) });

  // 1. Merged task whose remote branch survived an external merge (no --delete-branch).
  await call("ensureWorktree", { taskId: "remote-merged" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "remote-merged");
  fs.writeFileSync(path.join(lane, "greet.txt"), "hello\n");
  runGit(lane, ["add", "-A"]);
  runGit(lane, ["commit", "-q", "-m", "feat: greet"]);
  const tip = runGit(lane, ["rev-parse", "HEAD"]).trim();
  runGit(lane, ["push", "-q", "-u", "origin", "factory/remote-merged"]);

  await call("planVerdict", { taskId: "remote-merged", size: "small", why: "remote cleanup proof" });
  for (const role of ["builder", "verifier", "reviewer"])
    await call("launchAgent", { taskId: "remote-merged", role, task: "do" });
  await call("setStatus", { taskId: "remote-merged", status: "reviewing", commit: tip });
  await call("runCheck", { taskId: "remote-merged" });
  await call("recordApproval", { taskId: "remote-merged", role: "reviewer", commit: tip, ok: true });
  await call("recordApproval", { taskId: "remote-merged", role: "verifier", commit: tip, ok: true });

  // Simulate an external merge (e.g. human merges PR on GitHub or `gh pr merge` without --delete-branch).
  runGit(root, ["clone", "-q", bare, merger]);
  runGit(merger, ["config", "user.name", "Human Reviewer"]);
  runGit(merger, ["config", "user.email", "human@example.com"]);
  runGit(merger, ["merge", "--no-ff", "-q", "origin/factory/remote-merged", "-m", "Merge PR #1"]);
  runGit(merger, ["push", "-q", "origin", "main"]);
  runGit(dir, ["fetch", "-q", "origin"]);

  const merged = await call("mergeTask", { taskId: "remote-merged" });
  record(merged.includes('Task "remote-merged" meets the merge gate'), "mergeTask confirms external merge on origin/main", merged);

  const cleaned = await call("cleanupTask", { taskId: "remote-merged" });
  record(
    cleaned.includes("Deleted remote branch origin/factory/remote-merged.") &&
      cleaned.includes('Task "remote-merged" merged. Resources released.'),
    "cleanup reports deleting the surviving remote branch",
    cleaned,
  );
  record(!fs.existsSync(lane), "cleanup removes the merged worktree directory", String(fs.existsSync(lane)));
  const localRef = spawnSync("git", ["-C", dir, "show-ref", "--verify", "--quiet", "refs/heads/factory/remote-merged"]);
  record(localRef.status !== 0, "no local factory/<taskId> branch remains after cleanup", `status=${localRef.status}`);
  const remoteRef = runGit(bare, ["for-each-ref", "--format=%(refname)", "refs/heads/factory/remote-merged"]).trim();
  record(remoteRef === "", "no remote factory/<taskId> branch remains on origin after cleanup", remoteRef || "(empty)");
  const trackingRef = spawnSync("git", ["-C", dir, "show-ref", "--verify", "--quiet", "refs/remotes/origin/factory/remote-merged"]);
  record(trackingRef.status !== 0, "no stale remotes/origin/factory/<taskId> tracking ref remains", `status=${trackingRef.status}`);

  // 2. Merged task whose remote branch was ALREADY deleted externally (e.g. GitHub auto-delete):
  // cleanup succeeds cleanly and prunes the stale local tracking ref.
  await call("ensureWorktree", { taskId: "remote-gone" });
  const lane2 = path.join(dir, ".pi", "factory", "worktrees", "remote-gone");
  fs.writeFileSync(path.join(lane2, "two.txt"), "two\n");
  runGit(lane2, ["add", "-A"]);
  runGit(lane2, ["commit", "-q", "-m", "feat: two"]);
  const tip2 = runGit(lane2, ["rev-parse", "HEAD"]).trim();
  runGit(lane2, ["push", "-q", "-u", "origin", "factory/remote-gone"]);
  await call("planVerdict", { taskId: "remote-gone", size: "small", why: "already deleted remote" });
  for (const role of ["builder", "verifier", "reviewer"])
    await call("launchAgent", { taskId: "remote-gone", role, task: "do" });
  await call("setStatus", { taskId: "remote-gone", status: "reviewing", commit: tip2 });
  await call("runCheck", { taskId: "remote-gone" });
  await call("recordApproval", { taskId: "remote-gone", role: "reviewer", commit: tip2, ok: true });
  await call("recordApproval", { taskId: "remote-gone", role: "verifier", commit: tip2, ok: true });
  runGit(merger, ["fetch", "-q", "origin"]);
  runGit(merger, ["merge", "--no-ff", "-q", "origin/factory/remote-gone", "-m", "Merge PR #2"]);
  runGit(merger, ["push", "-q", "origin", "main"]);
  runGit(bare, ["branch", "-D", "factory/remote-gone"]);
  runGit(dir, ["fetch", "-q", "origin"]);
  await call("mergeTask", { taskId: "remote-gone" });
  const cleaned2 = await call("cleanupTask", { taskId: "remote-gone" });
  record(
    cleaned2.includes('Task "remote-gone" merged. Resources released.') &&
      !cleaned2.includes("could not be deleted") &&
      !cleaned2.includes("check failed"),
    "cleanup is idempotent when the remote branch was already deleted",
    cleaned2,
  );
  const trackingRef2 = spawnSync("git", ["-C", dir, "show-ref", "--verify", "--quiet", "refs/remotes/origin/factory/remote-gone"]);
  record(trackingRef2.status !== 0, "cleanup prunes stale remote-tracking ref when remote branch was already gone", `status=${trackingRef2.status}`);

  // 3. Non-merged (abandoned/running) task: remote branch is preserved so unmerged work is never lost.
  await call("ensureWorktree", { taskId: "remote-unmerged" });
  const lane3 = path.join(dir, ".pi", "factory", "worktrees", "remote-unmerged");
  fs.writeFileSync(path.join(lane3, "wip.txt"), "wip\n");
  runGit(lane3, ["add", "-A"]);
  runGit(lane3, ["commit", "-q", "-m", "feat: wip"]);
  runGit(lane3, ["push", "-q", "-u", "origin", "factory/remote-unmerged"]);
  await call("cleanupTask", { taskId: "remote-unmerged" });
  const keptLocal3 = spawnSync("git", ["-C", dir, "show-ref", "--verify", "--quiet", "refs/heads/factory/remote-unmerged"]);
  const keptRemote3 = runGit(bare, ["for-each-ref", "--format=%(refname)", "refs/heads/factory/remote-unmerged"]).trim();
  record(
    keptLocal3.status === 0 && keptRemote3 === "refs/heads/factory/remote-unmerged",
    "cleanup preserves both local and remote branches for a non-merged task",
    JSON.stringify({ local: keptLocal3.status, remote: keptRemote3 }),
  );
});

test("a dead lane resumes at its branch tip and keeps the commits", async () => {
  const dir = gitLaneRepo();
  fakeVerify(dir);
  withCheck(dir, "test -f README.md");
  const { call } = harness(dir, { bashResult: realBash(dir) });
  await call("ensureWorktree", { taskId: "res1" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "res1");
  fs.writeFileSync(path.join(lane, "kept.txt"), "kept\n");
  runGit(lane, ["add", "-A"]);
  runGit(lane, ["commit", "-q", "-m", "feat: kept work"]);
  const tip = runGit(lane, ["rev-parse", "HEAD"]).trim();

  // The directory dies behind the factory's back; the branch and its commit remain.
  fs.rmSync(lane, { recursive: true, force: true });
  runGit(dir, ["worktree", "prune"]);

  const resumed = await call("ensureWorktree", { taskId: "res1" });
  record(
    resumed.includes('Lane resumed for "res1"') && resumed.includes(`(tip ${tip.slice(0, 7)},`),
    "ensureWorktree resumes the missing lane at the branch tip",
    resumed,
  );
  // The resume marker's ref is the branch the add asked git for; an unbound shell variable
  // would print an empty ref here instead of the lane's branch.
  record(resumed.includes("on branch factory/res1"), "the resume marker names the branch it checked out", resumed);
  record(fs.existsSync(path.join(lane, "kept.txt")), "the committed file is back in the resumed lane", "kept.txt missing");
  record(runGit(lane, ["rev-parse", "HEAD"]).trim() === tip, "the resumed worktree is at the saved branch tip", runGit(lane, ["rev-parse", "HEAD"]).trim());
  record(
    runGit(dir, ["rev-parse", "refs/heads/factory/res1"]).trim() === tip,
    "the branch still points at the same commit",
    runGit(dir, ["rev-parse", "refs/heads/factory/res1"]).trim(),
  );
  const recorded = await readTaskFile(dir, "res1");
  record(
    recorded.lane?.state === "live" && recorded.lane?.tip === tip,
    "the lane is recorded live at the recovered tip",
    JSON.stringify(recorded.lane),
  );
  const events = (await readLedgerFile(dir)).events.filter((event) => event.taskId === "res1");
  const dead = events.find((event) => event.kind === "lane-dead");
  const back = events.find((event) => event.kind === "lane-resumed");
  record(
    dead?.note?.includes(tip.slice(0, 7)) && back?.note?.includes(tip) && back?.note?.includes("branch=factory/res1"),
    "the ledger records dead with the last tip and resumed with the recovered tip",
    JSON.stringify({ dead, back }),
  );
});

test("a stale directory or a wrong branch is diagnosed dead and refused", async () => {
  const dir = gitLaneRepo();
  fakeVerify(dir);
  withCheck(dir, "test -f README.md");
  const { call } = harness(dir, { bashResult: realBash(dir) });

  const stale = path.join(dir, ".pi", "factory", "worktrees", "stale1");
  fs.mkdirSync(stale, { recursive: true });
  fs.writeFileSync(path.join(stale, "keep-me.txt"), "mine\n");
  const refused = await call("ensureWorktree", { taskId: "stale1" });
  record(
    refused.startsWith("Refused:") && refused.includes("expected factory/stale1"),
    "a stale directory is diagnosed, not adopted",
    refused,
  );
  record(fs.existsSync(path.join(stale, "keep-me.txt")), "the stale directory is never deleted", "stale file missing");
  const staleRecord = await readTaskFile(dir, "stale1");
  record(
    staleRecord.lane?.state === "dead" && staleRecord.lane?.path === stale,
    "the stale lane is recorded dead with its path",
    JSON.stringify(staleRecord.lane),
  );
  const staleEvent = (await readLedgerFile(dir)).events.find((event) => event.taskId === "stale1" && event.kind === "lane-dead");
  record(
    staleEvent?.note?.includes("expected factory/stale1") && staleEvent?.note?.includes("on branch main"),
    "the dead event carries the observed detail",
    JSON.stringify(staleEvent),
  );

  await call("ensureWorktree", { taskId: "wrong1" });
  const wrongLane = path.join(dir, ".pi", "factory", "worktrees", "wrong1");
  runGit(wrongLane, ["checkout", "-q", "-b", "side-track"]);
  const wrong = await call("ensureWorktree", { taskId: "wrong1" });
  record(
    wrong.startsWith("Refused:") && wrong.includes("on branch side-track") && wrong.includes("expected factory/wrong1"),
    "a worktree on another branch is refused with the observed branch",
    wrong,
  );
  record(
    (await readTaskFile(dir, "wrong1")).lane?.state === "dead",
    "the wrong-branch worktree is recorded dead",
    JSON.stringify((await readTaskFile(dir, "wrong1")).lane),
  );
});

test("a worktree of another repository is diagnosed dead", async () => {
  const dir = gitLaneRepo();
  const other = gitLaneRepo();
  fakeVerify(dir);
  withCheck(dir, "test -f README.md");
  const lane = path.join(dir, ".pi", "factory", "worktrees", "other1");
  fs.mkdirSync(path.dirname(lane), { recursive: true });
  runGit(other, ["worktree", "add", "-q", lane, "-B", "factory/other1"]);
  const { call } = harness(dir, { bashResult: realBash(dir) });

  const refused = await call("ensureWorktree", { taskId: "other1" });
  record(
    refused.startsWith("Refused:") && refused.includes("different repository"),
    "a worktree of another repository is refused as a different repo",
    refused,
  );
  const recorded = await readTaskFile(dir, "other1");
  record(
    recorded.lane?.state === "dead" && recorded.lane?.path === lane,
    "the foreign worktree is recorded dead with its path",
    JSON.stringify(recorded.lane),
  );
  record(fs.existsSync(path.join(lane, "README.md")), "the other repository's worktree is untouched", "foreign worktree missing");
});

test("two task ids that sanitize alike get distinct lanes and branches", async () => {
  const dir = gitLaneRepo();
  fakeVerify(dir);
  withCheck(dir, "test -f README.md");
  const { call } = harness(dir, { bashResult: realBash(dir) });
  // Both pairs collide under the old sanitizer: a/b and a?b both become a_b, p/1 becomes p_1,
  // and p_1 is already clean. Distinct ids must still own distinct trees and branches.
  const ids = ["a/b", "a?b", "p/1", "p_1"];
  const opened = [];
  for (const taskId of ids) opened.push(await call("ensureWorktree", { taskId }));
  record(
    opened.every((out) => out.startsWith("Lane created")),
    "each colliding task id opens its own lane",
    opened.join(" | "),
  );
  const laneRoot = path.join(dir, ".pi", "factory", "worktrees");
  const laneNames = fs.readdirSync(laneRoot).sort();
  record(
    laneNames.length === ids.length && new Set(laneNames).size === ids.length,
    "every colliding id has its own lane directory",
    laneNames.join(","),
  );
  const branches = runGit(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads/factory"])
    .trim()
    .split("\n")
    .filter(Boolean);
  record(
    branches.length === ids.length && new Set(branches).size === ids.length,
    "every colliding id has its own factory branch",
    branches.join(","),
  );
  const lanes = new Map();
  for (const taskId of ids) lanes.set(taskId, (await readTaskFile(dir, taskId)).lane);
  record(
    ids.every((id) => lanes.get(id)?.state === "live"),
    "each colliding id is recorded live",
    ids.map((id) => `${id}:${lanes.get(id)?.state}`).join(" "),
  );
  const paths = ids.map((id) => lanes.get(id)?.path);
  record(new Set(paths).size === ids.length, "the recorded lane paths are all distinct", paths.join(","));
  record(
    ids.every((id) => {
      const lane = lanes.get(id);
      return (
        typeof lane?.branch === "string" &&
        lane.branch.startsWith("factory/") &&
        path.basename(lane.path) === lane.branch.slice("factory/".length)
      );
    }),
    "each recorded branch names its own lane directory",
    ids.map((id) => `${lanes.get(id)?.branch} @ ${lanes.get(id)?.path}`).join(" | "),
  );
  record(
    ids.every((id) => {
      const lane = lanes.get(id);
      return typeof lane?.path === "string" && runGit(lane.path, ["rev-parse", "--abbrev-ref", "HEAD"]).trim() === lane.branch;
    }),
    "each lane is checked out on its own branch",
    ids.map((id) => `${id}:${lanes.get(id)?.path}`).join(" | "),
  );
  const first = lanes.get("a/b");
  const repeat = await call("ensureWorktree", { taskId: "a/b" });
  record(
    repeat.startsWith(`Task "a/b" already has a live lane at ${first?.path} on branch ${first?.branch} `),
    "the same id resolves to the same lane and branch on a repeat call",
    repeat,
  );
  record(
    fs.readdirSync(laneRoot).length === ids.length,
    "the repeat call opens nothing new",
    fs.readdirSync(laneRoot).join(","),
  );
});

test("a refused lane does not pin the base", async () => {
  const dir = gitLaneRepo();
  fakeVerify(dir);
  withCheck(dir, "test -f README.md");
  runGit(dir, ["branch", "rebase/base", "main"]);
  const { call } = harness(dir, { bashResult: realBash(dir) });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "deadbase1");
  fs.mkdirSync(lane, { recursive: true });
  fs.writeFileSync(path.join(lane, "stale.txt"), "x\n");

  const refused = await call("ensureWorktree", { taskId: "deadbase1" });
  record(refused.startsWith("Refused:"), "the stale lane is refused", refused);
  const dead = await readTaskFile(dir, "deadbase1");
  record(
    dead.baseBranch === null && dead.lane?.state === "dead" && typeof dead.lane?.baseBranch === "string",
    "a refused lane records the observed base on the lane but does not pin the task",
    JSON.stringify({ base: dead.baseBranch, lane: dead.lane }),
  );

  fs.rmSync(lane, { recursive: true, force: true });
  const created = await call("ensureWorktree", { taskId: "deadbase1", base: "rebase/base" });
  record(created.includes("from rebase/base"), "the first successful open may still choose the base", created);
  record(
    (await readTaskFile(dir, "deadbase1")).baseBranch === "rebase/base",
    "the successful open pins the base",
    (await readTaskFile(dir, "deadbase1")).baseBranch,
  );
});

test("cleanup records a removed lane and an incomplete removal truthfully", async () => {
  const dir = gitLaneRepo();
  fakeVerify(dir);
  withCheck(dir, "test -f README.md");
  const { call } = harness(dir, { bashResult: realBash(dir) });

  // Dead lane: the directory is gone but the branch keeps a commit; cleanup does not fail.
  await call("ensureWorktree", { taskId: "clgit1" });
  const deadLane = path.join(dir, ".pi", "factory", "worktrees", "clgit1");
  fs.writeFileSync(path.join(deadLane, "kept.txt"), "kept\n");
  runGit(deadLane, ["add", "-A"]);
  runGit(deadLane, ["commit", "-q", "-m", "feat: kept"]);
  const deadTip = runGit(deadLane, ["rev-parse", "HEAD"]).trim();
  fs.rmSync(deadLane, { recursive: true, force: true });
  runGit(dir, ["worktree", "prune"]);
  const cleaned = await call("cleanupTask", { taskId: "clgit1" });
  record(
    cleaned.includes("resources released; it is still running."),
    "cleanup of an already-missing lane does not fail",
    cleaned,
  );
  const deadRecord = await readTaskFile(dir, "clgit1");
  record(
    deadRecord.lane?.state === "removed" && deadRecord.lane?.tip === deadTip,
    "an already-missing lane is recorded removed with its last tip",
    JSON.stringify(deadRecord.lane),
  );
  const deadCleanup = (await readLedgerFile(dir)).events.find(
    (event) => event.taskId === "clgit1" && event.kind === "cleanup",
  );
  record(
    deadCleanup?.note?.includes(deadTip) && deadCleanup?.note?.includes("already-gone"),
    "the cleanup event records the path, tip, and that it was already gone",
    JSON.stringify(deadCleanup),
  );
  const keptBranch = spawnSync("git", ["-C", dir, "show-ref", "--verify", "--quiet", "refs/heads/factory/clgit1"]);
  record(
    keptBranch.status === 0,
    "cleanup preserves the local branch for a non-merged task",
    `show-ref exit=${keptBranch.status}`,
  );

  // Incomplete: a locked worktree survives `worktree remove --force`, and cleanup says so.
  await call("ensureWorktree", { taskId: "clgit2" });
  const lockedLane = path.join(dir, ".pi", "factory", "worktrees", "clgit2");
  runGit(dir, ["worktree", "lock", "--reason", "test lock", lockedLane]);
  const incomplete = await call("cleanupTask", { taskId: "clgit2" });
  record(
    incomplete.includes("Cleanup incomplete") && incomplete.includes("resources were not released"),
    "an incomplete removal is reported, not claimed",
    incomplete,
  );
  record(fs.existsSync(lockedLane), "the locked lane is still present", "locked lane missing");
  const stuck = await readTaskFile(dir, "clgit2");
  record(stuck.lane?.state === "dead", "the surviving lane is recorded dead", JSON.stringify(stuck.lane));
  const stuckEvent = (await readLedgerFile(dir)).events.find(
    (event) => event.taskId === "clgit2" && event.kind === "cleanup",
  );
  record(stuckEvent?.note?.startsWith("incomplete "), "the cleanup event says the removal was incomplete", JSON.stringify(stuckEvent));
});

test("runCheck refuses a lane that is not the task's worktree", async () => {
  const dir = gitLaneRepo();
  fakeVerify(dir);
  withCheck(dir, "test -f README.md");
  const { call } = harness(dir, { bashResult: realBash(dir) });
  await call("ensureWorktree", { taskId: "rcgit1" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "rcgit1");
  runGit(lane, ["checkout", "-q", "-b", "side-track"]);
  const out = await call("runCheck", { taskId: "rcgit1" });
  record(
    out.startsWith("Refused: the recorded lane") && out.includes("side-track") && out.includes('ensureWorktree("rcgit1")'),
    "runCheck refuses a lane on another branch instead of measuring it",
    out,
  );
  record(
    (await readTaskFile(dir, "rcgit1")).check === null,
    "no check is recorded from an invalid lane",
    JSON.stringify((await readTaskFile(dir, "rcgit1")).check),
  );
});

test("an obstructed lane is recorded dead and never forced", async () => {
  const dir = gitLaneRepo();
  fakeVerify(dir);
  withCheck(dir, "test -f README.md");
  const { call } = harness(dir, { bashResult: realBash(dir) });

  // The task's branch is already checked out at another path: another checkout is never forced.
  const other = path.join(dir, ".pi", "factory", "other-checkout");
  runGit(dir, ["worktree", "add", "-q", other, "-B", "factory/clash1"]);
  const clashTip = runGit(other, ["rev-parse", "HEAD"]).trim();
  const refused = await call("ensureWorktree", { taskId: "clash1" });
  record(
    refused.startsWith("Refused:") && refused.includes("checked out at") && refused.includes("Nothing was forced"),
    "a branch checked out elsewhere is refused and never forced",
    refused,
  );
  const clash = await readTaskFile(dir, "clash1");
  record(
    clash.lane?.state === "dead" && clash.lane?.tip === clashTip,
    "the obstruction is recorded dead with the branch tip",
    JSON.stringify(clash.lane),
  );
  const clashEvent = (await readLedgerFile(dir)).events.find(
    (event) => event.taskId === "clash1" && event.kind === "lane-dead",
  );
  record(clashEvent?.note?.includes("checked out at"), "the obstruction event names where the branch lives", JSON.stringify(clashEvent));
  record(runGit(other, ["rev-parse", "HEAD"]).trim() === clashTip, "the other checkout is untouched", runGit(other, ["rev-parse", "HEAD"]).trim());

  // A stale registration for this very lane path blocks a plain add. The resume prunes that
  // administrative record (never a directory) and checks the branch out at its tip.
  await call("ensureWorktree", { taskId: "staleadd1" });
  const staleLane = path.join(dir, ".pi", "factory", "worktrees", "staleadd1");
  fs.writeFileSync(path.join(staleLane, "kept.txt"), "kept\n");
  runGit(staleLane, ["add", "-A"]);
  runGit(staleLane, ["commit", "-q", "-m", "feat: kept behind a stale registration"]);
  const staleTip = runGit(staleLane, ["rev-parse", "HEAD"]).trim();
  fs.rmSync(staleLane, { recursive: true, force: true }); // the registration is deliberately left behind
  record(
    runGit(dir, ["worktree", "list", "--porcelain"]).includes(staleLane),
    "the removed lane path is still registered, which is the obstruction",
    runGit(dir, ["worktree", "list", "--porcelain"]),
  );
  const resumedStale = await call("ensureWorktree", { taskId: "staleadd1" });
  record(
    resumedStale.includes('Lane resumed for "staleadd1"') && resumedStale.includes(`(tip ${staleTip.slice(0, 7)},`),
    "a stale registration is pruned and the lane resumes at its branch tip",
    resumedStale,
  );
  record(
    fs.existsSync(path.join(staleLane, "kept.txt")) && runGit(staleLane, ["rev-parse", "HEAD"]).trim() === staleTip,
    "the stale registration's committed work is back and the worktree is at the saved tip",
    runGit(staleLane, ["rev-parse", "HEAD"]).trim(),
  );
  const stale = await readTaskFile(dir, "staleadd1");
  record(stale.lane?.state === "live" && stale.lane?.tip === staleTip, "the pruned lane is recorded live at the recovered tip", JSON.stringify(stale.lane));
  const staleEvents = (await readLedgerFile(dir)).events.filter(
    (event) => event.taskId === "staleadd1" && (event.kind === "lane-dead" || event.kind === "lane-resumed"),
  );
  record(
    staleEvents.some((event) => event.kind === "lane-dead" && event.note?.includes(staleTip.slice(0, 7))) &&
      staleEvents.some(
        (event) =>
          event.kind === "lane-resumed" &&
          event.note?.includes(staleTip) &&
          event.note?.includes("pruned stale registration"),
      ),
    "the ledger records dead then resumed with the tip and the prune",
    JSON.stringify(staleEvents.map((event) => `${event.kind}: ${event.note}`)),
  );
  record(
    runGit(dir, ["rev-parse", "refs/heads/factory/staleadd1"]).trim() === staleTip,
    "the branch tip is untouched by the pruned resume",
    runGit(dir, ["rev-parse", "refs/heads/factory/staleadd1"]).trim(),
  );
});

test("a prune that clears nothing is reported with the real obstruction", async () => {
  const dir = gitLaneRepo();
  fakeVerify(dir);
  withCheck(dir, "test -f README.md");
  const { call } = harness(dir, { bashResult: realBash(dir) });

  await call("ensureWorktree", { taskId: "lockres1" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "lockres1");
  fs.writeFileSync(path.join(lane, "kept.txt"), "kept\n");
  runGit(lane, ["add", "-A"]);
  runGit(lane, ["commit", "-q", "-m", "feat: kept under a lock"]);
  const tip = runGit(lane, ["rev-parse", "HEAD"]).trim();
  // A locked registration survives `worktree prune` even with its directory gone: the resume
  // prunes, nothing is cleared, and the add is still blocked.
  runGit(dir, ["worktree", "lock", "--reason", "held elsewhere", lane]);
  fs.rmSync(lane, { recursive: true, force: true });
  record(
    runGit(dir, ["worktree", "list", "--porcelain"]).includes("locked held elsewhere"),
    "the locked registration is still listed after its directory is gone",
    runGit(dir, ["worktree", "list", "--porcelain"]),
  );

  const refused = await call("ensureWorktree", { taskId: "lockres1" });
  record(
    refused.startsWith("Refused:") && refused.includes("could not be resumed on branch factory/lockres1"),
    "a locked registration refuses the resume",
    refused,
  );
  record(
    refused.includes("locked worktree") && refused.includes(`git worktree unlock '${lane}'`),
    "the refusal names the locked registration git reported and an action that can clear it",
    refused,
  );
  record(
    refused.includes("The prune in this call did not clear the record") && !refused.includes("was pruned in this call"),
    "the refusal carries the prune result and never claims a prune that cleared nothing",
    refused,
  );
  const event = (await readLedgerFile(dir)).events.find(
    (event) => event.taskId === "lockres1" && event.kind === "lane-dead" && event.note?.startsWith("resume failed at "),
  );
  record(
    event?.note?.includes("locked worktree") && event?.note?.includes("prune did not clear it"),
    "the dead event carries the real obstruction and the prune result",
    JSON.stringify(event),
  );
  record(
    runGit(dir, ["rev-parse", "refs/heads/factory/lockres1"]).trim() === tip,
    "the branch tip is untouched by the refused resume",
    runGit(dir, ["rev-parse", "refs/heads/factory/lockres1"]).trim(),
  );
  record(!fs.existsSync(lane), "the refused resume created no directory at the lane path", String(fs.existsSync(lane)));
});

test("a resume blocked by the lane path itself is refused and leaves it alone", async () => {
  const dir = gitLaneRepo();
  fakeVerify(dir);
  withCheck(dir, "test -f README.md");
  const { call } = harness(dir, { bashResult: realBash(dir) });

  await call("ensureWorktree", { taskId: "symres1" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "symres1");
  fs.writeFileSync(path.join(lane, "kept.txt"), "kept\n");
  runGit(lane, ["add", "-A"]);
  runGit(lane, ["commit", "-q", "-m", "feat: kept behind the obstruction"]);
  const tip = runGit(lane, ["rev-parse", "HEAD"]).trim();
  fs.rmSync(lane, { recursive: true, force: true });
  runGit(dir, ["worktree", "prune"]);
  // A dangling symlink answers `[ -e ]` with false, so the resume is reached; `worktree add`
  // still refuses a path that exists, and no prune can clear it.
  const target = path.join(dir, "not-a-lane");
  fs.symlinkSync(target, lane);

  const refused = await call("ensureWorktree", { taskId: "symres1" });
  record(
    refused.startsWith(`Refused: the lane at ${lane} could not be resumed on branch factory/symres1`),
    "the resume failure is refused with the lane and branch",
    refused,
  );
  record(
    refused.includes("already exists") && refused.includes("move it aside"),
    "the refusal names the obstruction git reported and an action that can work",
    refused,
  );
  record(
    !refused.includes("was pruned in this call") && !refused.includes("git worktree prune"),
    "no prune is claimed or suggested when no prune was attempted",
    refused,
  );
  const event = (await readLedgerFile(dir)).events.find(
    (event) => event.taskId === "symres1" && event.kind === "lane-dead" && event.note?.startsWith("resume failed at "),
  );
  record(
    event?.note?.startsWith(`resume failed at ${lane}:`) && event?.note?.includes("already exists"),
    "the ledger records the failed resume with git's own output",
    JSON.stringify(event),
  );
  record(
    runGit(dir, ["rev-parse", "refs/heads/factory/symres1"]).trim() === tip,
    "the branch tip is unchanged by the failed resume",
    runGit(dir, ["rev-parse", "refs/heads/factory/symres1"]).trim(),
  );
  record(
    fs.lstatSync(lane).isSymbolicLink() && fs.readlinkSync(lane) === target && !fs.existsSync(target),
    "the obstruction is left exactly as it was found",
    fs.readlinkSync(lane),
  );
  const after = await readTaskFile(dir, "symres1");
  record(
    after.lane?.state === "dead" && after.lane?.tip === tip,
    "the task records a dead lane at the surviving branch tip",
    JSON.stringify(after.lane),
  );
});

test("a lane whose parent path is blocked is reported as not created", async () => {
  const dir = gitLaneRepo();
  fakeVerify(dir);
  withCheck(dir, "test -f README.md");
  const { call } = harness(dir, { bashResult: realBash(dir) });
  // `.pi/factory/worktrees` is a file: `worktree add` cannot make the lane directory.
  const lane = path.join(dir, ".pi", "factory", "worktrees", "blkadd1");
  fs.mkdirSync(path.join(dir, ".pi", "factory"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "factory", "worktrees"), "a file where the lane directory belongs\n");

  const blocked = await call("ensureWorktree", { taskId: "blkadd1" });
  record(
    blocked.startsWith(`Lane not created at ${lane} from main: exit 128.`),
    "the create failure names the lane, the base, and the exit code",
    blocked,
  );
  record(
    blocked.includes("could not create leading directories") && blocked.includes('ensureWorktree("blkadd1")'),
    "the create failure carries git's output and a next step",
    blocked,
  );
  // `-B` writes the branch before git checks the path, so the refusal must name what it left
  // behind instead of claiming that no branch was touched.
  const createdBranch = blocked.includes("git created branch factory/blkadd1 at ");
  record(
    createdBranch && !blocked.includes("no branch was touched"),
    "the refusal names the branch git created instead of claiming none was touched",
    blocked,
  );
  record(
    createdBranch && runGit(dir, ["rev-parse", "refs/heads/factory/blkadd1"]).trim() === runGit(dir, ["rev-parse", "HEAD"]).trim(),
    "the named branch really exists at the base after the refused create",
    runGit(dir, ["rev-parse", "refs/heads/factory/blkadd1"]).trim(),
  );
  const task = await readTaskFile(dir, "blkadd1");
  record(
    task.lane?.state === "dead" && task.lane?.tip === null,
    "the task is recorded with a dead lane and no tip",
    JSON.stringify(task.lane),
  );
  const event = (await readLedgerFile(dir)).events.find(
    (event) => event.taskId === "blkadd1" && event.kind === "lane-dead",
  );
  record(
    event?.note?.startsWith(`create failed at ${lane}:`),
    "the ledger records the create failure at the lane",
    JSON.stringify(event),
  );
  record(!fs.existsSync(lane), "no lane directory exists after the refused create", String(fs.existsSync(lane)));
});

test("a nested-spawn failure still records the role session", async () => {
  const dir = workspace();
  fakeVerify(dir);
  withCheck(dir);
  const { call, subagentCalls } = harness(dir, { bashResult: checkStub({ commit: "abcdef1" }), subagentFails: true });
  await call("planVerdict", { taskId: "lat1", size: "small", why: "handoff probe" });
  const first = await call("launchAgent", { taskId: "lat1", role: "builder", task: "build" });
  record(first.includes("Dispatch RECORDED for builder"), "builder session survives a nested-spawn failure", first.slice(0, 200));
  const attempts = subagentCalls.filter((c) => c.name === "subagent").length;
  const second = await call("launchAgent", { taskId: "lat1", role: "verifier", task: "verify" });
  record(second.includes("Dispatch RECORDED for verifier"), "second launch records its own role session", second.slice(0, 80));
  record(second.includes("directly with the subagent tool"), "second launch still hands off a direct launch", second.slice(0, 120));
  record(
    subagentCalls.filter((c) => c.name === "subagent").length === attempts,
    "the handed-off launch never retries the nested path",
    String(subagentCalls.length),
  );
  const recorded = await readTaskFile(dir, "lat1");
  record(
    recorded.sessions.length === 2 &&
      recorded.sessions.map((session) => session.role).join(",") === "builder,verifier" &&
      recorded.sessions.every((session) => session.launch === "handoff"),
    "both roles have their own session, each marked as handed off",
    JSON.stringify(recorded.sessions),
  );
  await call("setStatus", { taskId: "lat1", status: "reviewing", commit: "abcdef1" });
  await call("launchAgent", { taskId: "lat1", role: "reviewer", task: "review" });
  await call("runCheck", { taskId: "lat1" });
  const ok = await call("recordApproval", { taskId: "lat1", role: "verifier", commit: "abcdef1", ok: true });
  record(ok === 'Recorded verifier approval for "lat1" at abcdef1: ok=true.', "verifier approval accepted after a handed-off launch and passing check", ok);
  const settled = await waitForRoleSession(dir, "lat1", "verifier");
  record(
    settled?.status === "terminal" && settled.state?.outcome?.result?.ok === true,
    "the verifier approval settled its role session",
    JSON.stringify(settled?.state?.outcome),
  );
});

test("a refused lane opening does not freeze the base the lane records", async () => {
  const dir = workspace();
  const lanes = new Set();
  fakeVerify(dir);
  const stub = laneStub(lanes, { base: "main" });
  let failed = false;
  const { call } = harness(dir, {
    bashResult: (command) => {
      if (!failed && /worktree add /.test(String(command ?? ""))) {
        failed = true;
        return "WT:1:path exists";
      }
      return stub(command);
    },
  });
  await call("planVerdict", { taskId: "base1", size: "small", why: "lane base" });
  const refused = await call("ensureWorktree", { taskId: "base1", base: "alt" });
  record(refused.includes("Lane not created"), "the first open is refused", refused);
  const dead = await readTaskFile(dir, "base1");
  record(dead.baseBranch === null, "a refused open pins no task base", String(dead.baseBranch));
  const opened = await call("ensureWorktree", { taskId: "base1", base: "main" });
  record(opened.includes("Lane created"), "the second open from another base succeeds", opened);
  const live = await readTaskFile(dir, "base1");
  record(live.baseBranch === "main", "the task base is the one the worktree was opened from", String(live.baseBranch));
  record(
    live.lane?.baseBranch === "main",
    "the lane does not keep the refused attempt's base",
    String(live.lane?.baseBranch),
  );
});

test("cleanupTask is resource-only and keeps the status", async () => {
  const dir = workspace();
  const lanes = new Set();
  fakeVerify(dir);
  const { call } = harness(dir, { bashResult: laneStub(lanes) });
  await call("planVerdict", { taskId: "rclean1", size: "small", why: "cleanup probe" });
  await call("launchAgent", { taskId: "rclean1", role: "builder", task: "build" });
  await call("ensureWorktree", { taskId: "rclean1" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "rclean1");
  await call("setStatus", { taskId: "rclean1", status: "reviewing", commit: "abcdef1" });
  const out = await call("cleanupTask", { taskId: "rclean1" });
  const after = await readTaskFile(dir, "rclean1");
  record(after.status === "reviewing", "cleanup leaves a reviewing task reviewing", after.status);
  record(!lanes.has(lane), "the lane is still removed", [...lanes].join(",") || "(no lanes)");
  record(out.includes("resources released; it is still reviewing."), "cleanup note names the surviving status", out);
  const builder = await readRoleSession(dir, "rclean1", "builder");
  record(
    builder?.status === "sleeping",
    "cleanup leaves a live session alone on a non-terminal task",
    JSON.stringify({ status: builder?.status, outcome: builder?.state?.outcome }),
  );
});

test("cleanup closes a live role session left on a terminal task", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "cs1", size: "small", why: "stray session" });
  await call("launchAgent", { taskId: "cs1", role: "reviewer", task: "review" });
  // A status settled outside mergeTask leaves its session live; cleanup owes it a close.
  await durableOf(mod).updateTask(dir, "cs1", (t) => {
    t.status = "merged";
    t.commit = "abcdef1";
  });
  const out = await call("cleanupTask", { taskId: "cs1" });
  const session = await waitForRoleSession(dir, "cs1", "reviewer");
  record(out.includes("Closed 1 live role session on the terminal task."), "cleanup reports the session it closed", out);
  record(
    session?.status === "terminal" &&
      session.state?.outcome?.status === "completed" &&
      session.state?.outcome?.result?.role === "reviewer" &&
      session.state?.outcome?.result?.commit === null &&
      session.state?.outcome?.result?.ok === null,
    "the stray session is closed without a verdict it never rendered",
    JSON.stringify(session?.state?.outcome),
  );
  // A close is not a verdict: the session cleanup closed cannot be replayed as an approval for
  // work the role never judged. This is the receipt rule the whole merge gate rests on.
  const replay = await call("recordApproval", { taskId: "cs1", role: "reviewer", commit: "abcdef1", ok: true });
  record(replay.includes("ok=none"), "the closed session cannot back an approval", replay);
  const recorded = await readTaskFile(dir, "cs1");
  record(recorded.status === "merged", "cleanup keeps the terminal status it found", recorded.status);
});

test("short and full SHAs canonicalise to the same commit across setStatus, runCheck, recordApproval, and canMerge", async () => {
  // Direction 1 (the observed live failure): setStatus with short SHA, runCheck in lane,
  // recordApproval with short SHA (and reviewer with full SHA), canMerge accepts.
  const dir = gitLaneRepo();
  fakeVerify(dir);
  withCheck(dir, "test -f README.md");
  const { call } = harness(dir, { bashResult: realBash(dir) });
  await call("ensureWorktree", { taskId: "sha1" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "sha1");
  fs.writeFileSync(path.join(lane, "work.txt"), "one\n");
  runGit(lane, ["add", "-A"]);
  runGit(lane, ["commit", "-q", "-m", "feat: lane commit one"]);
  const fullSha = runGit(lane, ["rev-parse", "HEAD"]).trim();
  const shortSha7 = fullSha.slice(0, 7);

  await call("planVerdict", { taskId: "sha1", size: "small", why: "sha canonicalisation" });
  for (const role of ["builder", "verifier", "reviewer"])
    await call("launchAgent", { taskId: "sha1", role, task: "do" });

  const statusOut = await call("setStatus", { taskId: "sha1", status: "verifying", commit: shortSha7 });
  record(statusOut.includes('is now verifying'), "setStatus accepts short SHA in lane", statusOut);
  const afterStatus = await readTaskFile(dir, "sha1");
  record(afterStatus.commit === fullSha, "setStatus stores canonical full SHA for short input", afterStatus.commit);

  const checkOut = await call("runCheck", { taskId: "sha1" });
  record(
    checkOut.includes(`on ${fullSha}`) && !checkOut.includes(`on ${shortSha7},`),
    "runCheck prints the canonical full SHA it stored and compares",
    checkOut,
  );
  const afterCheck = await readTaskFile(dir, "sha1");
  record(afterCheck.check?.commit === fullSha, "runCheck stores canonical full SHA", afterCheck.check?.commit);

  const verOut = await call("recordApproval", { taskId: "sha1", role: "verifier", commit: shortSha7, ok: true });
  record(
    verOut === `Recorded verifier approval for "sha1" at ${fullSha}: ok=true.`,
    "recordApproval accepts short SHA against runCheck's canonical SHA and prints canonical SHA",
    verOut,
  );
  const revOut = await call("recordApproval", { taskId: "sha1", role: "reviewer", commit: fullSha, ok: true });
  record(
    revOut === `Recorded reviewer approval for "sha1" at ${fullSha}: ok=true.`,
    "recordApproval accepts full SHA and prints canonical SHA",
    revOut,
  );

  const gate1 = await call("canMerge", { taskId: "sha1" });
  record(
    gate1 === `Task "sha1" meets the merge gate at ${fullSha} on base main.`,
    "canMerge accepts when setStatus used short SHA and approvals mixed short/full",
    gate1,
  );

  // Direction 2 (reverse): setStatus with full SHA, recordApproval with short SHA for both roles.
  await call("ensureWorktree", { taskId: "sha2" });
  const lane2 = path.join(dir, ".pi", "factory", "worktrees", "sha2");
  fs.writeFileSync(path.join(lane2, "work2.txt"), "two\n");
  runGit(lane2, ["add", "-A"]);
  runGit(lane2, ["commit", "-q", "-m", "feat: lane commit two"]);
  const fullSha2 = runGit(lane2, ["rev-parse", "HEAD"]).trim();
  const shortSha2 = fullSha2.slice(0, 7);

  await call("planVerdict", { taskId: "sha2", size: "small", why: "sha reverse canonicalisation" });
  for (const role of ["builder", "verifier", "reviewer"])
    await call("launchAgent", { taskId: "sha2", role, task: "do" });

  await call("setStatus", { taskId: "sha2", status: "verifying", commit: fullSha2 });
  await call("runCheck", { taskId: "sha2" });
  const rev2 = await call("recordApproval", { taskId: "sha2", role: "reviewer", commit: shortSha2, ok: true });
  const ver2 = await call("recordApproval", { taskId: "sha2", role: "verifier", commit: shortSha2, ok: true });
  record(
    rev2 === `Recorded reviewer approval for "sha2" at ${fullSha2}: ok=true.` &&
      ver2 === `Recorded verifier approval for "sha2" at ${fullSha2}: ok=true.`,
    "reverse direction: approvals recorded with short SHA canonicalise to full SHA",
    JSON.stringify({ rev2, ver2 }),
  );
  const gate2 = await call("canMerge", { taskId: "sha2" });
  record(
    gate2 === `Task "sha2" meets the merge gate at ${fullSha2} on base main.`,
    "reverse direction: canMerge accepts full setStatus + short recordApproval",
    gate2,
  );

  // Bogus / unknown SHA refusal cases: setStatus and recordApproval both refuse cleanly.
  const bogus = "deadbeef";
  const badStatus = await call("setStatus", { taskId: "sha2", status: "reviewing", commit: bogus });
  record(
    badStatus.startsWith("Refused:") && badStatus.includes(`commit "${bogus}"`),
    "setStatus refuses an unknown SHA cleanly",
    badStatus,
  );
  const afterBadStatus = await readTaskFile(dir, "sha2");
  record(afterBadStatus.commit === fullSha2, "refused bogus setStatus leaves canonical commit intact", afterBadStatus.commit);

  await call("launchAgent", { taskId: "sha2", role: "reviewer", task: "re-review" });
  const badApproval = await call("recordApproval", { taskId: "sha2", role: "reviewer", commit: bogus, ok: true });
  record(
    badApproval.startsWith("Refused:") && badApproval.includes(`commit "${bogus}"`),
    "recordApproval refuses an unknown SHA cleanly instead of storing a bogus string",
    badApproval,
  );
  const nonHexApproval = await call("recordApproval", { taskId: "sha2", role: "reviewer", commit: "not-a-sha!", ok: true });
  record(
    nonHexApproval.startsWith("Refused:"),
    "recordApproval refuses a malformed SHA cleanly",
    nonHexApproval,
  );
});

test("canMerge refusals name the repair call and dispatched roles", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "rep1", size: "small", why: "repair probe" });
  await call("launchAgent", { taskId: "rep1", role: "builder", task: "build" });
  await call("setStatus", { taskId: "rep1", status: "reviewing", commit: "abcdef1" });
  const gate = await call("canMerge", { taskId: "rep1" });
  record(gate.includes("(dispatched: builder)"), "refusal names the dispatched roles", gate);
  record(gate.includes('Next: launchAgent("rep1","reviewer")'), "refusal names the repair launch", gate);
  record(gate.includes('recordApproval("rep1","reviewer",abcdef1,true)'), "refusal names the repair approval with the commit", gate);
});

test("verifier launch carries the verification skill path", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call, subagentCalls } = harness(dir);
  await call("planVerdict", { taskId: "vs1", size: "small", why: "probe" });
  const skillDir = path.join(dir, ".pi", "skills", "verify-app");
  const skillPath = path.join(skillDir, "SKILL.md");
  await call("launchAgent", { taskId: "vs1", role: "verifier", task: "verify it" });
  const verifierSent = subagentCalls.filter((c) => c.name === "subagent").at(-1).args.task;
  record(verifierSent.includes(`Verification skill: ${skillPath}.`), "verifier brief includes the skill path", verifierSent.slice(0, 200));
  record(
    verifierSent.includes(`Resolve skill-relative paths such as features/*.md against the skill directory (${skillDir}), never against the task lane.`),
    "verifier brief resolves skill-relative paths against the skill directory, not the lane",
    verifierSent.slice(0, 400),
  );
  record(verifierSent.includes("A passing configured check is not verification by itself."), "verifier brief says a passing check is not verification", verifierSent.slice(-200));
  await call("launchAgent", { taskId: "vs1", role: "builder", task: "build it" });
  const builderSent = subagentCalls.filter((c) => c.name === "subagent").at(-1).args.task;
  record(!builderSent.includes("Verification skill:"), "builder brief carries no verification skill line", builderSent.slice(0, 200));
});

test("verifier running in a real gitignored lane resolves skill feature files via the briefed skill directory", async () => {
  const repo = tempGitRepo();
  fs.writeFileSync(path.join(repo, ".gitignore"), ".pi/\n");
  runGit(repo, ["add", ".gitignore"]);
  runGit(repo, ["commit", "-q", "-m", "chore(app): ignore .pi"]);

  // Task zero writes SKILL.md and features/gate.md in the gitignored main checkout.
  const skillDir = path.join(repo, ".pi", "skills", "verify-app");
  const featureRel = path.join("features", "gate.md");
  fs.mkdirSync(path.join(skillDir, "features"), { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: verify-app\ndescription: verify app\n---\nSee `features/gate.md`.\n",
  );
  fs.writeFileSync(path.join(skillDir, featureRel), "# Gate feature\nrun check\n");

  const { call, subagentCalls } = harness(repo, { bashResult: realBash(repo) });
  await call("planVerdict", { taskId: "vfeat1", size: "small", why: "feature resolution check" });
  await call("ensureWorktree", { taskId: "vfeat1" });
  await call("launchAgent", { taskId: "vfeat1", role: "verifier", task: "verify feature" });

  const launch = subagentCalls.filter((c) => c.name === "subagent").at(-1).args;
  const laneCwd = launch.cwd;
  record(
    Boolean(laneCwd) && fs.existsSync(laneCwd) && laneCwd !== repo,
    "verifier runs with cwd set to the live lane worktree",
    String(laneCwd),
  );
  // Pre-fix failure mode: resolving features/gate.md against the lane cwd does not exist because .pi/ is gitignored.
  const laneRelative = path.resolve(laneCwd, featureRel);
  const laneDotPi = path.join(laneCwd, ".pi", "skills", "verify-app", featureRel);
  record(
    !fs.existsSync(laneRelative) && !fs.existsSync(laneDotPi),
    "feature file is absent from the lane worktree (gitignored .pi/)",
    `${laneRelative} / ${laneDotPi}`,
  );
  // Documented resolution: extract the briefed skill directory and resolve features/gate.md against it.
  const match = launch.task.match(/against the skill directory \(([^)]+)\)/);
  const briefedSkillDir = match?.[1] ?? "";
  record(briefedSkillDir === skillDir, "verifier brief names the exact skill directory", briefedSkillDir);
  const resolvedFeature = path.resolve(briefedSkillDir, featureRel);
  record(
    fs.existsSync(resolvedFeature) && fs.readFileSync(resolvedFeature, "utf8").includes("# Gate feature"),
    "verifier in lane reads features/gate.md via the briefed skill directory",
    resolvedFeature,
  );
});

test("builder launch carries the commit protocol path and its skill list", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call, subagentCalls } = harness(dir);
  await call("planVerdict", { taskId: "cs1", size: "small", why: "probe" });
  await call("launchAgent", { taskId: "cs1", role: "builder", task: "build it" });
  const sent = subagentCalls.filter((c) => c.name === "subagent").at(-1);
  record(sent.args.task.includes("Commit protocol:"), "builder brief carries the commit protocol line", sent.args.task.slice(0, 300));
  record(sent.args.task.includes("skills/commit-protocol/SKILL.md"), "builder brief carries the protocol path", sent.args.task.slice(0, 300));
  record(
    JSON.stringify(sent.args.options?.skill) === JSON.stringify(["reuse-first", "model-the-domain", "diagnose-fix", "prototype-variants"]) &&
      !("skill" in sent.args),
    "builder launch passes its exact skill list under options.skill",
    JSON.stringify({ options: sent.args.options, topLevelSkill: sent.args.skill }),
  );
});

test("verifier launch carries no commit protocol and no catalog skills", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call, subagentCalls } = harness(dir);
  await call("planVerdict", { taskId: "vs2", size: "small", why: "probe" });
  await call("launchAgent", { taskId: "vs2", role: "verifier", task: "verify it" });
  const sent = subagentCalls.filter((c) => c.name === "subagent").at(-1);
  record(!sent.args.task.includes("Commit protocol:"), "verifier brief carries no protocol line", sent.args.task.slice(0, 300));
  record(sent.args.options?.skill === false && !("skill" in sent.args), "verifier launch passes options.skill false", JSON.stringify({ options: sent.args.options, topLevelSkill: sent.args.skill }));
});

test("every launch passes an explicit skill plan, never true or omitted", async () => {
  const dir = workspace();
  fakeVerify(dir);
  const { call, subagentCalls } = harness(dir);
  await call("planVerdict", { taskId: "all1", size: "small", why: "probe" });
  const expected = {
    builder: ["reuse-first", "model-the-domain", "diagnose-fix", "prototype-variants"],
    verifier: false,
    reviewer: false,
    planner: false,
    "docs-updater": false,
    evaluator: false,
    head: ["maintain-factory", "addressing-blockers", "create-verification"],
  };
  for (const role of Object.keys(expected)) {
    await call("launchAgent", { taskId: "all1", role, task: "do the thing" });
  }
  const launches = subagentCalls.filter((c) => c.name === "subagent");
  record(launches.length === Object.keys(expected).length, "every role was launched once", String(launches.length));
  const bad = launches.filter(
    (c) =>
      "skill" in c.args ||
      !c.args.options ||
      !("skill" in c.args.options) ||
      c.args.options.skill === true ||
      (Array.isArray(c.args.options.skill) && c.args.options.skill.includes("*")),
  );
  record(bad.length === 0, "no launch passes top-level skill, omits options.skill, passes true, or uses a wildcard", JSON.stringify(bad.map((c) => ({ skill: c.args.skill, options: c.args.options }))));
  const mismatched = launches.filter(
    (c, i) => JSON.stringify(c.args.options?.skill) !== JSON.stringify(Object.values(expected)[i]),
  );
  record(mismatched.length === 0, "each launch passes exactly its role's skill plan under options.skill", JSON.stringify(mismatched.map((c) => c.args.options?.skill)));
});

test("every granted builder skill is referenced in the builder brief", () => {
  const brief = fs.readFileSync(new URL("../agents/builder.md", import.meta.url), "utf8");
  const builderSkills = ["reuse-first", "model-the-domain", "diagnose-fix", "prototype-variants"];
  record(
    builderSkills.every((s) => brief.includes(`\`${s}\``)),
    "the builder brief references each granted skill by name",
    builderSkills.filter((s) => !brief.includes(`\`${s}\``)).join(", ") || "(all referenced)",
  );
});

test("the commit protocol is not registered in pi.skills", () => {
  const pkg = readJson(new URL("../package.json", import.meta.url));
  const skills = Array.isArray(pkg?.pi?.skills) ? pkg.pi.skills : [];
  record(!skills.some((s) => String(s).includes("commit-protocol")), "pi.skills does not register the commit protocol", JSON.stringify(skills));
  record(skills.length >= 1, "pi.skills still registers the shared role skills", String(skills.length));
});

// Guard fixtures: real temp git repos checked by the real guard. Identity in these repos is
// the recorded factory identity: git config and the seeded .pi/factory.json carry the same
// neutral test identity, so any other config or commit identity is a plain mismatch.
function seedIdentity(dir, name = "Test Dev", email = "dev@example.com") {
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".pi", "factory.json"),
    `${JSON.stringify({ identity: { name, email } }, null, 2)}\n`,
  );
}

function tempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-guard-"));
  dirs.push(dir);
  runGit(dir, ["init", "-q", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Test Dev"]);
  runGit(dir, ["config", "user.email", "dev@example.com"]);
  seedIdentity(dir);
  return dir;
}

function runGit(dir, args, env = {}) {
  const res = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { ...cleanEnv(), ...env } });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

// Lane diagnosis is real git state: worktrees, common dirs, branch tips, and locks. The stub
// cannot express those, so the lane cases below run the extension's scripts against this repository.
function gitLaneRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-lane-"));
  dirs.push(dir);
  runGit(dir, ["init", "-q", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Test Dev"]);
  runGit(dir, ["config", "user.email", "dev@example.com"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# repo\n");
  runGit(dir, ["add", "-A"]);
  runGit(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

// The harness's bash tool, backed by the real shell: stdout and stderr together, as the tool's
// text result. `onCommand` observes every command the extension issued.
function realBash(dir, onCommand) {
  return (command) => {
    const res = spawnSync("bash", ["-c", command], { encoding: "utf8", cwd: dir, env: cleanEnv() });
    const output = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    if (onCommand) onCommand(command, output);
    return output;
  };
}

function runGuard(args, cwd, env = {}) {
  return spawnSync(process.execPath, [GUARD, ...args], { encoding: "utf8", cwd, env: { ...cleanEnv(), ...env } });
}

// Identity env vars are never part of a test fixture's ambient environment: git itself exports
// the author it is about to use to hooks, and tests re-add an override only when they mean one.
function cleanEnv() {
  const env = { ...process.env };
  for (const k of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"]) {
    delete env[k];
  }
  return env;
}

test("a role-shaped identity is a plain mismatch against the recorded identity", async () => {
  const repo = tempGitRepo();
  fs.writeFileSync(path.join(repo, "MSG"), "feat(factory): clean subject\n");
  for (const [name, email] of [
    ["factory.head", "head@factory.local"],
    ["factory-head", "head@factory.local"],
    ["Test Dev", "factory-head@factory.local"],
    ["Alice Dev", "dev@example.com"],
    ["Test Dev", "alice@example.com"],
  ]) {
    runGit(repo, ["config", "user.name", name]);
    runGit(repo, ["config", "user.email", email]);
    const res = runGuard(["--message-file", path.join(repo, "MSG")], repo);
    record(res.status !== 0, `hook mode refuses ${name} <${email}> as a plain mismatch`, `status ${res.status}`);
    record(
      res.stdout.includes(
        `git config identity ${name} <${email}> is not the recorded factory identity Test Dev <dev@example.com>`,
      ),
      "the rejection names both the got and the recorded identities",
      res.stdout,
    );
    record(res.stdout.includes("Valid example:"), "rejection prints a valid example", res.stdout);
  }
});

test("the guard accepts the recorded identity in hook and range mode", async () => {
  const repo = tempGitRepo();
  runGit(repo, ["config", "core.hooksPath", TRACKED_HOOKS]);
  fs.writeFileSync(path.join(repo, "MSG"), "feat(factory): clean subject\n");
  const hook = runGuard(["--message-file", path.join(repo, "MSG")], repo);
  record(hook.status === 0, "hook mode passes when git config equals the recorded identity", hook.stdout);
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  fs.writeFileSync(path.join(repo, "file.txt"), "x\n");
  runGit(repo, ["add", "file.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): second"]);
  const range = runGuard(["--range", "HEAD~1..HEAD", repo], repo);
  record(range.status === 0, "range mode passes when author and committer equal the recorded identity", range.stdout);
});

test("a custom commitScopes set opens its scopes and keeps others closed", async () => {
  const repo = tempGitRepo();
  const cfg = path.join(repo, ".pi", "factory.json");
  const seeded = readJson(cfg);
  fs.writeFileSync(cfg, `${JSON.stringify({ ...seeded, commitScopes: ["api", "cli"] }, null, 2)}\n`);
  runGit(repo, ["config", "core.hooksPath", TRACKED_HOOKS]);
  fs.writeFileSync(path.join(repo, "MSG"), "feat(api): open the scope\n");
  const hook = runGuard(["--message-file", path.join(repo, "MSG")], repo);
  record(hook.status === 0, "hook mode passes a declared custom scope", hook.stdout);
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(api): seed"]);
  fs.writeFileSync(path.join(repo, "file.txt"), "x\n");
  runGit(repo, ["add", "file.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(cli): second"]);
  const range = runGuard(["--range", "HEAD~1..HEAD", repo], repo);
  record(range.status === 0, "range mode passes declared custom scopes", range.stdout);

  fs.writeFileSync(path.join(repo, "MSG"), "feat(ui): outside the set\n");
  const bad = runGuard(["--message-file", path.join(repo, "MSG")], repo);
  record(bad.status !== 0, "an undeclared scope still fails", `status ${bad.status}`);
  record(
    bad.stdout.includes(`scope "ui" is outside the workspace set declared in ${cfg}: api, cli`),
    "the rejection names the declared set",
    bad.stdout,
  );
  record(
    bad.stdout.includes("Valid example: feat(api): enforce the commit protocol"),
    "the printed example uses a declared scope, not a global one",
    bad.stdout,
  );
  const example = bad.stdout.match(/Valid example: (.+)/)?.[1] ?? "";
  fs.writeFileSync(path.join(repo, "MSG"), `${example}\n`);
  const examplePass = runGuard(["--message-file", path.join(repo, "MSG")], repo);
  record(examplePass.status === 0, "the printed example itself passes in the custom-scope workspace", examplePass.stdout);
});

test("absent or invalid commitScopes keeps the default set", async () => {
  const repo = tempGitRepo();
  fs.writeFileSync(path.join(repo, "MSG"), "feat(factory): default scope\n");
  const absent = runGuard(["--message-file", path.join(repo, "MSG")], repo);
  record(absent.status === 0, "absent commitScopes keeps the default factory scope valid", absent.stdout);
  const invalid = [[], ["Factory"], [123], "factory", ["", "docs"], ["docs!"], ["docs", 7]];
  for (const bad of invalid) {
    const cfg = path.join(repo, ".pi", "factory.json");
    const seeded = readJson(cfg);
    fs.writeFileSync(cfg, `${JSON.stringify({ ...seeded, commitScopes: bad }, null, 2)}\n`);
    fs.writeFileSync(path.join(repo, "MSG"), "feat(factory): still default\n");
    const res = runGuard(["--message-file", path.join(repo, "MSG")], repo);
    record(res.status === 0, `invalid commitScopes ${JSON.stringify(bad)} keeps the default set`, res.stdout);
    fs.writeFileSync(path.join(repo, "MSG"), "feat(ui): still closed\n");
    const closed = runGuard(["--message-file", path.join(repo, "MSG")], repo);
    record(closed.status !== 0, `the default set stays closed under ${JSON.stringify(bad)}`, `status ${closed.status}`);
    record(
      closed.stdout.includes("outside the default set: factory, docs, agents, skills"),
      "the rejection names the default set",
      closed.stdout,
    );
  }
});

test("the guard example keeps working with no repo at all", () => {
  const res = runGuard(["--example"], os.tmpdir());
  record(
    res.status === 0 && res.stdout.trim() === "feat(factory): enforce the commit protocol",
    "--example prints the default example without a repo",
    res.stdout,
  );
});

test("the guard resolves a relative repo argument before the ancestor walk", async () => {
  const repo = tempGitRepo();
  const rel = path.basename(repo);
  const parent = path.dirname(repo);
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  fs.writeFileSync(path.join(repo, "file.txt"), "x\n");
  runGit(repo, ["add", "file.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): second"]);
  const range = runGuard(["--range", "HEAD~1..HEAD", rel], parent);
  record(range.status === 0, "range mode walks a relative repo to the recorded identity", range.stdout);

  fs.rmSync(path.join(repo, ".pi"), { recursive: true, force: true });
  const missing = runGuard(["--range", "HEAD..HEAD", rel], parent);
  record(missing.status !== 0, "a relative repo without a config fails closed", `status ${missing.status}`);
  record(
    missing.stdout.includes(`no factory identity in ${path.join(repo, ".pi", "factory.json")}`),
    "the rejection names the resolved absolute config path",
    missing.stdout,
  );
  const reported = missing.stdout.match(/no factory identity in (\S+);/)?.[1] ?? "";
  record(
    !!reported && path.isAbsolute(reported),
    "the rejection reports an absolute config path, never the relative input",
    missing.stdout,
  );
});

test("a missing, incomplete, or unreadable factory identity fails closed with a repair line", async () => {
  const repo = tempGitRepo();
  fs.rmSync(path.join(repo, ".pi"), { recursive: true, force: true });
  fs.writeFileSync(path.join(repo, "MSG"), "feat(factory): clean subject\n");
  const noConfig = runGuard(["--message-file", path.join(repo, "MSG")], repo);
  record(noConfig.status !== 0, "hook mode refuses when no .pi/factory.json exists in the walk", `status ${noConfig.status}`);
  record(
    noConfig.stdout.includes(
      `no factory identity in ${path.join(repo, ".pi", "factory.json")}; add {"identity":{"name":"...","email":"..."}} to .pi/factory.json, or run /setup-factory in a new workspace`,
    ),
    "the rejection carries the full repair line with the missing path",
    noConfig.stdout,
  );
  record(noConfig.stdout.includes("Valid example:"), "rejection prints a valid example", noConfig.stdout);

  fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".pi", "factory.json"), '{"scopeDir":"."}\n');
  const incomplete = runGuard(["--message-file", path.join(repo, "MSG")], repo);
  record(incomplete.status !== 0, "an incomplete identity fails closed, not skipped", `status ${incomplete.status}`);
  record(incomplete.stdout.includes("no factory identity in"), "the incomplete rejection names the config path", incomplete.stdout);

  fs.writeFileSync(path.join(repo, ".pi", "factory.json"), "{not json");
  const unreadable = runGuard(["--message-file", path.join(repo, "MSG")], repo);
  record(unreadable.status !== 0, "an unreadable config fails closed, not skipped", `status ${unreadable.status}`);
  record(
    unreadable.stdout.includes('add {"identity":{"name":"...","email":"..."}} to .pi/factory.json, or run /setup-factory in a new workspace'),
    "the unreadable rejection carries the repair line",
    unreadable.stdout,
  );

  fs.rmSync(path.join(repo, ".pi"), { recursive: true, force: true });
  const range = runGuard(["--range", "HEAD..HEAD", repo], repo);
  record(range.status !== 0, "range mode refuses too when the identity is missing", `status ${range.status}`);
});

// D1: identity is the repo's *effective* git config (local falling back to global/system),
// the same lookup commit-guard.mjs uses. Global config is isolated per test so the suite is
// hermetic on any host, and every env override is restored in a finally block.
async function withGitEnv(overrides, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(overrides)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    // Every override goes back, XDG_CONFIG_HOME included: nothing a test set outlives it.
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function globalIdentityFile(dir, name = "Global Dev", email = "global@example.com") {
  const file = path.join(dir, "global.gitconfig");
  fs.writeFileSync(file, `[user]\n\tname = ${name}\n\temail = ${email}\n`);
  return file;
}

function emptyGlobalIdentityFile(dir) {
  const file = path.join(dir, "empty.gitconfig");
  fs.writeFileSync(file, "");
  return file;
}

// Git env for tests that must not see the host's config: an empty global config file, no system
// config, and an empty XDG_CONFIG_HOME, so a developer's global `core.excludesFile` — or the
// default `~/.config/git/ignore`, where `.pi/` may well be ignored — cannot decide the outcome.
// Used with withGitEnv, whose finally block restores every key here.
function isolatedGitEnv() {
  const dir = workspace();
  const xdg = path.join(dir, "xdg");
  fs.mkdirSync(xdg, { recursive: true });
  return { GIT_CONFIG_GLOBAL: emptyGlobalIdentityFile(dir), GIT_CONFIG_NOSYSTEM: "1", XDG_CONFIG_HOME: xdg };
}

function unsetLocalIdentity(repo) {
  for (const key of ["user.name", "user.email"]) {
    try {
      runGit(repo, ["config", "--unset", key]);
    } catch {
      // already unset
    }
  }
}

function localIdentity(repo) {
  const read = (key) => {
    try {
      return runGit(repo, ["config", "--local", "--get", key]).trim();
    } catch {
      return "";
    }
  };
  return { name: read("user.name"), email: read("user.email") };
}

test("/setup-factory records the repo identity and prints it", async () => {
  const dir = tempGitRepo();
  fs.rmSync(path.join(dir, ".pi"), { recursive: true, force: true });
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    const { run } = harness(dir);
    await run("setup-factory");
  } finally {
    console.log = orig;
  }
  const config = readConfig(dir);
  record(
    config.identity?.name === "Test Dev" && config.identity?.email === "dev@example.com",
    "setup records the git config identity",
    JSON.stringify(config.identity),
  );
  record(
    logs.join("\n").includes("Identity: Test Dev <dev@example.com>"),
    "setup prints the recorded identity in the summary",
    logs.join("\n"),
  );
});

test("/setup-factory without a git identity omits the field and says how to set it", async () => {
  const dir = workspace();
  fakeRepo(dir); // not a git repo: a host global identity must not leak into the config
  const globalFile = globalIdentityFile(dir);
  const logs = await withGitEnv({ GIT_CONFIG_GLOBAL: globalFile, GIT_CONFIG_NOSYSTEM: "1" }, () =>
    withLogs(async () => {
      const { run } = harness(dir);
      await run("setup-factory");
    }),
  );
  const config = readConfig(dir);
  record(!("identity" in config), "setup omits the identity field in a non-git directory even with a global identity", JSON.stringify(Object.keys(config)));
  record(
    logs.join("\n").includes('git config user.name "..."'),
    "setup prints how to set the identity",
    logs.join("\n"),
  );
});

test("/setup-factory records the effective global identity on a fresh clone", async () => {
  const repo = tempGitRepo();
  // A commit gives the fresh repo an observed scope, so the guarded commit below passes.
  fs.writeFileSync(path.join(repo, "app.js"), "export const x = 1;\n");
  runGit(repo, ["add", "app.js"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  fs.rmSync(path.join(repo, ".pi"), { recursive: true, force: true });
  unsetLocalIdentity(repo); // a fresh clone whose user.name/email live only in ~/.gitconfig
  const globalFile = globalIdentityFile(repo);
  await withGitEnv({ GIT_CONFIG_GLOBAL: globalFile, GIT_CONFIG_NOSYSTEM: "1" }, async () => {
    const logs = await withLogs(async () => {
      const { run } = harness(repo);
      await run("setup-factory");
    });
    const config = readConfig(repo);
    record(
      config.identity?.name === "Global Dev" && config.identity?.email === "global@example.com",
      "setup records the global identity when no local identity exists",
      JSON.stringify(config.identity),
    );
    record(
      logs.join("\n").includes("Identity: Global Dev <global@example.com>"),
      "setup prints the global identity in the summary",
      logs.join("\n"),
    );
    record(
      JSON.stringify(localIdentity(repo)) === JSON.stringify({ name: "", email: "" }),
      "setup never writes a local git identity to record it",
      JSON.stringify(localIdentity(repo)),
    );

    fs.writeFileSync(path.join(repo, "MSG"), "feat(factory): commit with the global identity\n");
    const res = runGuard(["--message-file", path.join(repo, "MSG")], repo);
    record(res.status === 0, "a commit carrying the recorded global identity passes commit-guard", res.stdout);
  });
});

test("/setup-factory prefers the local identity over the global identity", async () => {
  const repo = tempGitRepo(); // local Test Dev
  fs.rmSync(path.join(repo, ".pi"), { recursive: true, force: true });
  const globalFile = globalIdentityFile(repo);
  await withGitEnv({ GIT_CONFIG_GLOBAL: globalFile, GIT_CONFIG_NOSYSTEM: "1" }, async () => {
    const logs = await withLogs(async () => {
      const { run } = harness(repo);
      await run("setup-factory");
    });
    const config = readConfig(repo);
    record(
      config.identity?.name === "Test Dev" && config.identity?.email === "dev@example.com",
      "the local identity wins over the global identity",
      JSON.stringify(config.identity),
    );
    record(!logs.join("\n").includes("Global Dev"), "setup never reports the shadowed global identity", logs.join("\n"));
  });
});

test("update records the effective identity when the factory has none", async () => {
  const globalOnly = tempGitRepo();
  unsetLocalIdentity(globalOnly);
  const globalCfg = path.join(globalOnly, ".pi", "factory.json");
  const globalSeeded = readJson(globalCfg);
  delete globalSeeded.identity;
  fs.writeFileSync(globalCfg, `${JSON.stringify(globalSeeded, null, 2)}\n`);
  const globalFile = globalIdentityFile(globalOnly);
  await withGitEnv({ GIT_CONFIG_GLOBAL: globalFile, GIT_CONFIG_NOSYSTEM: "1" }, async () => {
    const logs = await withLogs(async () => {
      const { run } = harness(globalOnly);
      await run("setup-factory");
    });
    const config = readConfig(globalOnly);
    record(
      config.identity?.name === "Global Dev" && config.identity?.email === "global@example.com",
      "an update fills the missing identity from global git config",
      JSON.stringify(config.identity),
    );
    record(logs.join("\n").includes("Identity: Global Dev <global@example.com>"), "the update prints the picked-up identity", logs.join("\n"));
  });

  const localWins = tempGitRepo(); // local Test Dev
  const localCfg = path.join(localWins, ".pi", "factory.json");
  const localSeeded = readJson(localCfg);
  delete localSeeded.identity;
  fs.writeFileSync(localCfg, `${JSON.stringify(localSeeded, null, 2)}\n`);
  const shadowedGlobal = globalIdentityFile(localWins);
  await withGitEnv({ GIT_CONFIG_GLOBAL: shadowedGlobal, GIT_CONFIG_NOSYSTEM: "1" }, async () => {
    await withLogs(async () => {
      const { run } = harness(localWins);
      await run("setup-factory");
    });
    const config = readConfig(localWins);
    record(
      config.identity?.name === "Test Dev" && config.identity?.email === "dev@example.com",
      "an update keeps local-over-global precedence",
      JSON.stringify(config.identity),
    );
  });
});

test("a git repo with neither local nor global identity omits the field", async () => {
  const repo = tempGitRepo();
  fs.rmSync(path.join(repo, ".pi"), { recursive: true, force: true });
  unsetLocalIdentity(repo);
  const emptyGlobal = emptyGlobalIdentityFile(repo);
  const logs = await withGitEnv({ GIT_CONFIG_GLOBAL: emptyGlobal, GIT_CONFIG_NOSYSTEM: "1" }, () =>
    withLogs(async () => {
      const { run } = harness(repo);
      await run("setup-factory");
    }),
  );
  const config = readConfig(repo);
  record(!("identity" in config), "identity is omitted when neither local nor global config has one", JSON.stringify(Object.keys(config)));
  record(logs.join("\n").includes('git config user.name "..."'), "the repair line is printed", logs.join("\n"));
});

// Setup-update fixtures: real temp repos with a pre-existing factory config. The extension
// resolves hooks and the range script from the sandbox that copied the real scripts/, so the
// tests exercise the real install-hooks.sh and check-commits.sh files.
const SANDBOX_HOOKS = path.join(MOD_ROOT, "scripts", "hooks");
const SANDBOX_CHECK = path.join(MOD_ROOT, "scripts", "check-commits.sh");

async function withLogs(fn) {
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return logs;
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

function existingFactoryRepo(scopes = ["api", "api", "cli"]) {
  const repo = tempGitRepo();
  const cfg = path.join(repo, ".pi", "factory.json");
  fs.writeFileSync(
    cfg,
    `${JSON.stringify(
      {
        scopeDir: repo,
        createdAt: "2020-01-01T00:00:00.000Z",
        agents: ["head", "builder", "verifier", "reviewer"],
        subagent: "worker",
        flow: { roles: ["builder", "verifier", "reviewer"], optional: [], agreedAt: "2020-01-01T00:00:00.000Z" },
        mode: "on",
        check: { command: "bash scripts/prove.sh" },
        identity: { name: "Test Dev", email: "dev@example.com" },
      },
      null,
      2,
    )}\n`,
  );
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(repo, "scripts", "prove.sh"), "#!/bin/sh\nexit 0\n");
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  for (const scope of scopes) {
    const f = `f-${Math.random().toString(36).slice(2)}.txt`;
    fs.writeFileSync(path.join(repo, f), "x\n");
    runGit(repo, ["add", f]);
    runGit(repo, ["commit", "-q", "-m", `feat(${scope}): subject for ${scope}`]);
  }
  return repo;
}

test("updating an existing factory keeps its records and wires what is missing", async () => {
  const repo = existingFactoryRepo();
  const logs = await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });
  const config = readConfig(repo);
  record(
    JSON.stringify(config.flow) === JSON.stringify({ roles: ["builder", "verifier", "reviewer"], optional: [], agreedAt: "2020-01-01T00:00:00.000Z" }),
    "the update keeps the recorded flow",
    JSON.stringify(config.flow),
  );
  record(
    JSON.stringify(config.agents) === JSON.stringify(["head", "builder", "verifier", "reviewer"]),
    "the update keeps the recorded agents",
    JSON.stringify(config.agents),
  );
  record(config.createdAt === "2020-01-01T00:00:00.000Z", "the update keeps createdAt", config.createdAt);
  record(config.subagent === "worker", "the update keeps subagent", config.subagent);
  record(
    config.identity?.name === "Test Dev" && config.identity?.email === "dev@example.com",
    "the update keeps the recorded identity",
    JSON.stringify(config.identity),
  );
  record(
    config.check?.command?.startsWith("bash scripts/prove.sh"),
    "the original check line survives the update",
    config.check?.command,
  );
  record(
    countOccurrences(config.check?.command ?? "", "check-commits.sh") === 1,
    "the range line is appended exactly once",
    config.check?.command,
  );
  record(
    JSON.stringify(config.commitScopes) === JSON.stringify(["api", "cli", "factory"]),
    "commitScopes are recorded from history sorted by frequency then name",
    JSON.stringify(config.commitScopes),
  );
  record(
    runGit(repo, ["config", "core.hooksPath"]).trim() === SANDBOX_HOOKS,
    "the update wires core.hooksPath to the running package",
    runGit(repo, ["config", "core.hooksPath"]).trim(),
  );
  const text = logs.join("\n");
  record(text.includes("Factory already exists at"), "the update prints the existing-factory header", text.slice(0, 200));
  record(text.includes("Commit scopes: recorded the observed set api, cli, factory (counts: api 2, cli 1, factory 1)."), "the update reports the observed scope counts", text);
  record(text.includes("(unchanged)"), "the update reports what stayed unchanged", text);
  record(text.includes("Changed:"), "the update prints the summary", text);
  record(text.includes("check-commits.sh"), "the update prints the range wiring", text);
  record(!text.includes("Factory created. Scope:"), "the update never takes the fresh-setup path", text);
  record(
    !fs.existsSync(path.join(repo, ".pi", "factory", "task-zero.md")),
    "the update creates no task zero",
    String(fs.existsSync(path.join(repo, ".pi", "factory", "task-zero.md"))),
  );
  record(!fs.existsSync(path.join(repo, ".pi", "skills")), "the update creates no verify skill", "skills dir exists");
});

test("a second update run leaves the config byte-identical and reports nothing changed", async () => {
  const repo = existingFactoryRepo();
  await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });
  const bytes = fs.readFileSync(path.join(repo, ".pi", "factory.json"), "utf8");
  const second = await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });
  record(
    fs.readFileSync(path.join(repo, ".pi", "factory.json"), "utf8") === bytes,
    "the second run leaves .pi/factory.json byte-identical",
    "config bytes changed",
  );
  record(
    countOccurrences(readConfig(repo).check.command, "check-commits.sh") === 1,
    "the range line is still there exactly once",
    readConfig(repo).check.command,
  );
  const text = second.join("\n");
  record(text.includes("Changed: nothing."), "the second run says Changed: nothing.", text);
  record(text.includes("Range check: already wired (unchanged)"), "the second run reports the unchanged wiring", text);
});

test("an existing factory with a non-object config fails closed and leaves the bytes alone", async () => {
  for (const bad of ["null", "[]", '"text"']) {
    const repo = existingFactoryRepo();
    const cfg = path.join(repo, ".pi", "factory.json");
    fs.writeFileSync(cfg, bad);
    const logs = await withLogs(async () => {
      const { run } = harness(repo);
      await run("setup-factory");
    });
    record(
      fs.readFileSync(cfg, "utf8") === bad,
      `a ${bad} config is left byte-identical`,
      fs.readFileSync(cfg, "utf8"),
    );
    const text = logs.join("\n");
    record(
      text.includes(`Factory config at ${cfg} is not a JSON object. Repair it by hand, then re-run /setup-factory.`),
      `the ${bad} config prints the repair line`,
      text,
    );
  }
});

test("a stale check-commits.sh line is repaired to the running package", async () => {
  const repo = existingFactoryRepo();
  await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });
  const cfg = path.join(repo, ".pi", "factory.json");
  const config = readJson(cfg);
  config.check.command = config.check.command.replace(SANDBOX_CHECK, "/old/package/scripts/check-commits.sh");
  fs.writeFileSync(cfg, `${JSON.stringify(config, null, 2)}\n`);
  const logs = await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });
  const fixed = readConfig(repo).check.command;
  record(fixed.includes(SANDBOX_CHECK), "the stale line is replaced with the running package path", fixed);
  record(!fixed.includes("/old/package"), "the stale package path is gone", fixed);
  record(countOccurrences(fixed, "check-commits.sh") === 1, "the repaired line is still exactly one", fixed);
  record(logs.join("\n").includes("Range check: replaced"), "the update reports the replacement", logs.join("\n"));
});

test("update does not replace a recorded identity without a yes", async () => {
  const repo = existingFactoryRepo();
  runGit(repo, ["config", "user.name", "Alice Dev"]);
  runGit(repo, ["config", "user.email", "alice@example.com"]);
  const logs = await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });
  const kept = readConfig(repo).identity;
  record(kept?.name === "Test Dev" && kept?.email === "dev@example.com", "no UI keeps the recorded identity", JSON.stringify(kept));
  const text = logs.join("\n");
  record(text.includes("Test Dev <dev@example.com> (unchanged)"), "the kept identity is reported unchanged", text);
  record(text.includes("differs from the recorded identity"), "the difference is surfaced for a human", text);

  const yesLogs = await withLogs(async () => {
    const { run } = harness(repo, { hasUI: true, confirm: true });
    await run("setup-factory");
  });
  const replaced = readConfig(repo).identity;
  record(replaced?.name === "Alice Dev" && replaced?.email === "alice@example.com", "a confirmed yes replaces the recorded identity", JSON.stringify(replaced));
  record(yesLogs.join("\n").includes("replaced the recorded value after confirmation"), "the replacement is reported", yesLogs.join("\n"));
});

test("update with neither recorded nor git identity writes nothing and prints the repair line", async () => {
  const repo = tempGitRepo();
  runGit(repo, ["config", "--unset", "user.name"]);
  runGit(repo, ["config", "--unset", "user.email"]);
  const cfg = path.join(repo, ".pi", "factory.json");
  const seeded = readJson(cfg);
  delete seeded.identity;
  fs.writeFileSync(cfg, `${JSON.stringify(seeded, null, 2)}\n`);
  const bytes = fs.readFileSync(cfg, "utf8");
  const emptyGlobal = emptyGlobalIdentityFile(repo);
  await withGitEnv({ GIT_CONFIG_GLOBAL: emptyGlobal, GIT_CONFIG_NOSYSTEM: "1" }, async () => {
    const logs = await withLogs(async () => {
      const { run } = harness(repo);
      await run("setup-factory");
    });
    const config = readConfig(repo);
    record(!("identity" in config), "no identity key is invented", JSON.stringify(Object.keys(config)));
    record(
      logs.join("\n").includes('git config user.name "..."'),
      "the existing repair line is printed",
      logs.join("\n"),
    );
    record(fs.readFileSync(cfg, "utf8") === bytes, "no identity write means no config write", "config changed");
  });
});

test("update mode re-detects a check that appears after the first setup", async () => {
  const repo = existingFactoryRepo();
  await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });
  const cfg = path.join(repo, ".pi", "factory.json");
  // No check recorded and nothing to detect: drop the command and the fixture's prove.sh.
  const stripped = readConfig(repo);
  delete stripped.check;
  fs.writeFileSync(cfg, `${JSON.stringify(stripped, null, 2)}\n`);
  fs.rmSync(path.join(repo, "scripts", "prove.sh"), { force: true });
  const bytes = fs.readFileSync(cfg, "utf8");
  const none = await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });
  record(
    !("check" in readConfig(repo)),
    "a missing check with nothing to detect records no check",
    JSON.stringify(readConfig(repo).check ?? null),
  );
  record(
    fs.readFileSync(cfg, "utf8") === bytes,
    "a missing check with nothing to detect leaves the config byte-identical",
    "config changed",
  );
  const noneText = none.join("\n");
  record(
    noneText.includes("Range check: no check configured, so nothing is wired."),
    "the unchanged no-check line is printed",
    noneText,
  );
  record(
    noneText.includes("Still needs a human:") && noneText.includes("no check is configured"),
    "the no-check human line is kept",
    noneText,
  );

  // scripts/prove.sh appears: the next update detects it and wires the range check.
  fs.writeFileSync(path.join(repo, "scripts", "prove.sh"), "#!/bin/sh\nexit 0\n");
  const detected = await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });
  const wired = readConfig(repo).check?.command ?? "";
  record(wired.startsWith("bash scripts/prove.sh"), "the newly added prove.sh is detected and recorded", wired);
  record(countOccurrences(wired, "check-commits.sh") === 1, "the range line is appended exactly once", wired);
  const detectedText = detected.join("\n");
  record(detectedText.includes("Range check: detected bash scripts/prove.sh"), "the run reports the detected check", detectedText);
  record(detectedText.includes("Changed: check command."), "the detection is reported as a change", detectedText);

  // A recorded check is present now: the third run changes nothing and says so.
  const recorded = fs.readFileSync(cfg, "utf8");
  const third = await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });
  record(fs.readFileSync(cfg, "utf8") === recorded, "the third run leaves the config byte-identical", "config changed");
  record(
    countOccurrences(readConfig(repo).check?.command ?? "", "check-commits.sh") === 1,
    "the range line is still exactly once",
    readConfig(repo).check?.command,
  );
  const thirdText = third.join("\n");
  record(thirdText.includes("Changed: nothing."), "the third run reports Changed: nothing.", thirdText);
  record(thirdText.includes("Range check: already wired (unchanged)"), "the third run reports the unchanged wiring", thirdText);
});

test("a non-editable check command is left alone and the range line is printed", async () => {
  const repo = existingFactoryRepo();
  runGit(repo, ["config", "core.hooksPath", SANDBOX_HOOKS]); // pre-wired so hooks stay unchanged
  const cfg = path.join(repo, ".pi", "factory.json");
  const config = readJson(cfg);
  config.check = { command: "npm test" };
  config.commitScopes = ["api", "cli", "factory"]; // already recorded, so nothing else changes
  fs.writeFileSync(cfg, `${JSON.stringify(config, null, 2)}\n`);
  const bytes = fs.readFileSync(cfg, "utf8");
  const logs = await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });
  record(readConfig(repo).check?.command === "npm test", "the npm test command is unchanged", readConfig(repo).check?.command);
  record(logs.join("\n").includes("check-commits.sh"), "the range line is printed as advice", logs.join("\n"));
  record(fs.readFileSync(cfg, "utf8") === bytes, "no file was modified", "config changed");
});

test("a check script inside a nested repo is protected from the range wiring", async () => {
  const outer = tempGitRepo();
  const nested = path.join(outer, "vendor-tool");
  fs.mkdirSync(nested, { recursive: true });
  runGit(nested, ["init", "-q", "-b", "main"]);
  runGit(nested, ["config", "user.name", "Test Dev"]);
  runGit(nested, ["config", "user.email", "dev@example.com"]);
  fs.writeFileSync(path.join(nested, "run.sh"), "#!/bin/sh\nexit 0\n");
  runGit(nested, ["add", "run.sh"]);
  runGit(nested, ["commit", "-q", "-m", "feat(factory): nested seed"]);
  runGit(outer, ["add", "-f", "vendor-tool"]); // a gitlink entry, like the workspace gate
  fs.writeFileSync(path.join(outer, "seed.txt"), "s\n");
  runGit(outer, ["add", "seed.txt"]);
  runGit(outer, ["commit", "-q", "-m", "feat(factory): seed"]);
  runGit(outer, ["config", "core.hooksPath", SANDBOX_HOOKS]);
  const cfg = path.join(outer, ".pi", "factory.json");
  const seeded = readJson(cfg);
  fs.writeFileSync(cfg, `${JSON.stringify({ ...seeded, check: { command: "bash vendor-tool/run.sh" }, commitScopes: ["factory"] }, null, 2)}\n`);
  const bytes = fs.readFileSync(cfg, "utf8");
  const logs = await withLogs(async () => {
    const { run } = harness(outer);
    await run("setup-factory");
  });
  record(readConfig(outer).check?.command === "bash vendor-tool/run.sh", "the nested repo's check script is unchanged", readConfig(outer).check?.command);
  record(logs.join("\n").includes("check-commits.sh"), "the range line is printed instead", logs.join("\n"));
  record(fs.readFileSync(cfg, "utf8") === bytes, "no file was modified", "config changed");
});

test("fresh setup in a real git repo wires hooks and scopes, and a second run is idempotent", async () => {
  const repo = tempGitRepo();
  fs.rmSync(path.join(repo, ".pi"), { recursive: true, force: true });
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(repo, "scripts", "prove.sh"), "#!/bin/sh\nexit 0\n");
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  fs.writeFileSync(path.join(repo, "app.txt"), "x\n");
  runGit(repo, ["add", "app.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): app"]);
  const logs = await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });
  const config = readConfig(repo);
  record(
    config.identity?.name === "Test Dev" && config.identity?.email === "dev@example.com",
    "fresh setup records the git identity",
    JSON.stringify(config.identity),
  );
  record(JSON.stringify(config.commitScopes) === JSON.stringify(["factory"]), "fresh setup records the observed scopes", JSON.stringify(config.commitScopes));
  record(config.check?.command?.startsWith("bash scripts/prove.sh"), "fresh setup records the prove.sh check", config.check?.command);
  record(countOccurrences(config.check?.command ?? "", "check-commits.sh") === 1, "the range line rides on the recorded check", config.check?.command);
  record(runGit(repo, ["config", "core.hooksPath"]).trim() === SANDBOX_HOOKS, "fresh setup wires the hooks to the running package", runGit(repo, ["config", "core.hooksPath"]).trim());
  const text = logs.join("\n");
  record(text.includes("Factory created. Scope:"), "fresh setup prints the creation line", text.slice(-600));
  record(text.includes("Commit scopes: recorded the observed set factory (counts: factory 2)."), "fresh setup reports the scope counts", text);
  const bytes = fs.readFileSync(path.join(repo, ".pi", "factory.json"), "utf8");
  const second = await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });
  const secondText = second.join("\n");
  record(secondText.includes("Factory already exists at"), "the second run takes the update path", secondText.slice(0, 200));
  record(secondText.includes("Changed: nothing."), "the second run reports nothing changed", secondText);
  record(fs.readFileSync(path.join(repo, ".pi", "factory.json"), "utf8") === bytes, "the second run leaves the config byte-identical", "config changed");
});

test("the guard rejects a bad subject and prints a valid example", async () => {
  const repo = tempGitRepo();
  fs.writeFileSync(path.join(repo, "MSG"), "garbage message\n");
  const res = runGuard(["--message-file", path.join(repo, "MSG")], repo);
  record(res.status !== 0, "guard rejects a non-conventional subject", `status ${res.status}`);
  record(
    res.stdout.includes("Valid example: feat(factory): enforce the commit protocol"),
    "bad-subject rejection prints the valid example",
    res.stdout,
  );
});

test("the guard rejects env identity overrides and malformed messages", async () => {
  const repo = tempGitRepo();
  fs.writeFileSync(path.join(repo, "MSG"), "feat(factory): clean subject\n");
  const envRes = runGuard(["--message-file", path.join(repo, "MSG")], repo, { GIT_AUTHOR_NAME: "Override Dev" });
  record(envRes.status !== 0, "hook mode rejects env identity overrides", envRes.stdout);
  const cases = [
    ["feat(ui): add a button\n", "a scope outside the closed set"],
    ["feat(factory): \n", "a missing summary"],
    [`feat(factory): ${'x'.repeat(58)}\n`, "an oversized subject"],
    ["wip(factory): draft it\n", "a WIP marker"],
    ["fixup! feat(factory): earlier work\n", "a fixup marker"],
    ["Add a feature\n", "a non-conventional subject"],
    ["feat(factory): Add a feature\n", "an uppercase summary"],
    ["feat(factory): add a feature.\n", "a trailing period"],
  ];
  for (const [msg, label] of cases) {
    fs.writeFileSync(path.join(repo, "MSG"), msg);
    const res = runGuard(["--message-file", path.join(repo, "MSG")], repo);
    record(res.status !== 0, `guard rejects ${label}`, msg.trim());
  }
});

test("a --no-verify role commit lands locally but the range check fails it", async () => {
  const repo = tempGitRepo();
  runGit(repo, ["config", "core.hooksPath", TRACKED_HOOKS]);
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  fs.writeFileSync(path.join(repo, "file.txt"), "x\n");
  runGit(repo, ["add", "file.txt"]);
  const roleEnv = {
    GIT_AUTHOR_NAME: "factory-head",
    GIT_AUTHOR_EMAIL: "head@factory.local",
    GIT_COMMITTER_NAME: "factory-head",
    GIT_COMMITTER_EMAIL: "head@factory.local",
  };
  runGit(repo, ["commit", "-q", "--no-verify", "-m", "feat(factory): sneak a commit"], roleEnv);
  const landed = runGit(repo, ["log", "-1", "--format=%an <%ae>"]).trim();
  record(landed === "factory-head <head@factory.local>", "the --no-verify commit lands locally", landed);
  const res = runGuard(["--range", "HEAD~1..HEAD", repo], repo);
  record(res.status !== 0, "the range check fails the bypassed commit", `status ${res.status}`);
  record(res.stdout.includes("factory-head"), "the range rejection names the offending identity", res.stdout);
});

test("a good commit passes the tracked hook and the range check", async () => {
  const repo = tempGitRepo();
  runGit(repo, ["config", "core.hooksPath", TRACKED_HOOKS]);
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  fs.writeFileSync(path.join(repo, "file.txt"), "x\n");
  runGit(repo, ["add", "file.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): add the thing"]);
  const subject = runGit(repo, ["log", "-1", "--format=%s"]).trim();
  record(subject === "feat(factory): add the thing", "the good commit lands through the real hook", subject);
  const res = runGuard(["--range", "HEAD~1..HEAD", repo], repo);
  record(res.status === 0, "the range check passes on the good commit", res.stdout);
});

test("the range check passes an empty range and merge commits", async () => {
  const repo = tempGitRepo();
  runGit(repo, ["config", "core.hooksPath", TRACKED_HOOKS]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  runGit(repo, ["add", "a.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): start"]);
  const empty = runGuard(["--range", "HEAD..HEAD", repo], repo);
  record(empty.status === 0, "the range check passes an empty range", empty.stdout);
  runGit(repo, ["checkout", "-q", "-b", "side"]);
  fs.writeFileSync(path.join(repo, "b.txt"), "b\n");
  runGit(repo, ["add", "b.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): side work"]);
  runGit(repo, ["checkout", "-q", "main"]);
  runGit(repo, ["merge", "--no-ff", "-q", "-m", "Merge branch 'side'", "side"]);
  const res = runGuard(["--range", "HEAD~1..HEAD", repo], repo);
  record(res.status === 0, "the range check passes a merge commit", res.stdout);
});

test("the hook wiring check fails when the hook is missing or not executable", async () => {
  const repo = tempGitRepo();
  const unwired = runGuard(["--hooks", repo], repo);
  record(unwired.status !== 0, "the hook check fails with no hooksPath set", unwired.stdout);
  runGit(repo, ["config", "core.hooksPath", path.join(repo, "other-hooks")]);
  fs.mkdirSync(path.join(repo, "other-hooks"));
  const absent = runGuard(["--hooks", repo], repo);
  record(absent.status !== 0, "the hook check fails when the hook file is absent", absent.stdout);
  fs.writeFileSync(path.join(repo, "other-hooks", "commit-msg"), "#!/bin/sh\nexit 0\n");
  const notExec = runGuard(["--hooks", repo], repo);
  record(notExec.status !== 0, "the hook check fails when the hook is not executable", notExec.stdout);
  runGit(repo, ["config", "core.hooksPath", TRACKED_HOOKS]);
  const wired = runGuard(["--hooks", repo], repo);
  record(wired.status === 0, "the hook check passes when wired to the tracked hooks dir", wired.stdout);
  // core.hooksPath is repo-global, so a lane's gate sees the hooks wired from the repo's main
  // checkout. The check must accept that identical hook and reject a drifted copy of it.
  const copy = path.join(repo, "copied-hooks");
  fs.mkdirSync(copy);
  fs.copyFileSync(path.join(TRACKED_HOOKS, "commit-msg"), path.join(copy, "commit-msg"));
  fs.chmodSync(path.join(copy, "commit-msg"), 0o755);
  runGit(repo, ["config", "core.hooksPath", copy]);
  const sameHook = runGuard(["--hooks", repo], repo);
  record(sameHook.status === 0, "the hook check accepts an identical tracked hook from another worktree", sameHook.stdout);
  fs.appendFileSync(path.join(copy, "commit-msg"), "\n# local drift\n");
  const drifted = runGuard(["--hooks", repo], repo);
  record(drifted.status !== 0, "the hook check fails when the installed hook has drifted", drifted.stdout);
  runGit(repo, ["config", "core.hooksPath", TRACKED_HOOKS]);
});

test("unconfigured clone variants fail cleanly with one FAIL line and no stack trace", async () => {
  function unconfiguredClone({ hasConfig, hasHooks }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-unconfigured-"));
    dirs.push(dir);
    runGit(dir, ["init", "-q", "-b", "main"]);
    runGit(dir, ["config", "user.name", "Test Dev"]);
    runGit(dir, ["config", "user.email", "dev@example.com"]);
    if (hasConfig) seedIdentity(dir);
    if (hasHooks) runGit(dir, ["config", "core.hooksPath", TRACKED_HOOKS]);
    return dir;
  }

  // Variant 1: neither .pi/factory.json nor core.hooksPath.
  const neither = unconfiguredClone({ hasConfig: false, hasHooks: false });
  const neitherHooks = runGuard(["--hooks", neither], neither);
  record(
    neitherHooks.status === 1 &&
      neitherHooks.stderr === "" &&
      neitherHooks.stdout.trim().split("\n").length === 1 &&
      neitherHooks.stdout.startsWith("FAIL: core.hooksPath is not set"),
    "neither configured: --hooks prints one FAIL line and exits 1 with no stack trace",
    JSON.stringify({ status: neitherHooks.status, stdout: neitherHooks.stdout, stderr: neitherHooks.stderr }),
  );
  const neitherRange = runGuard(["--range", "HEAD..HEAD", neither], neither);
  record(
    neitherRange.status === 1 &&
      neitherRange.stderr === "" &&
      neitherRange.stdout.startsWith("FAIL: no factory identity in"),
    "neither configured: --range fails cleanly with no stack trace",
    JSON.stringify({ status: neitherRange.status, stdout: neitherRange.stdout, stderr: neitherRange.stderr }),
  );

  // Variant 2: .pi/factory.json present, no core.hooksPath.
  const noHooks = unconfiguredClone({ hasConfig: true, hasHooks: false });
  const noHooksRes = runGuard(["--hooks", noHooks], noHooks);
  record(
    noHooksRes.status === 1 &&
      noHooksRes.stderr === "" &&
      noHooksRes.stdout.trim().split("\n").length === 1 &&
      noHooksRes.stdout.startsWith("FAIL: core.hooksPath is not set"),
    "no hooksPath: --hooks prints one FAIL line and exits 1 with no stack trace",
    JSON.stringify({ status: noHooksRes.status, stdout: noHooksRes.stdout, stderr: noHooksRes.stderr }),
  );

  // Variant 3: core.hooksPath wired, no .pi/factory.json.
  const noConfig = unconfiguredClone({ hasConfig: false, hasHooks: true });
  const noConfigHooks = runGuard(["--hooks", noConfig], noConfig);
  record(
    noConfigHooks.status === 0 && noConfigHooks.stderr === "" && noConfigHooks.stdout.startsWith("hooks wired:"),
    "no config: --hooks passes cleanly when hooksPath is wired",
    JSON.stringify({ status: noConfigHooks.status, stdout: noConfigHooks.stdout, stderr: noConfigHooks.stderr }),
  );
  fs.writeFileSync(path.join(noConfig, "MSG"), "feat(factory): ok message\n");
  const noConfigMsg = runGuard(["--message-file", path.join(noConfig, "MSG")], noConfig);
  record(
    noConfigMsg.status === 1 &&
      noConfigMsg.stderr === "" &&
      noConfigMsg.stdout.startsWith("FAIL: no factory identity in"),
    "no config: --message-file fails cleanly with no stack trace",
    JSON.stringify({ status: noConfigMsg.status, stdout: noConfigMsg.stdout, stderr: noConfigMsg.stderr }),
  );

  // Variant 4: both .pi/factory.json and core.hooksPath configured, plus hook-wiring failures.
  const both = unconfiguredClone({ hasConfig: true, hasHooks: true });
  const bothHooks = runGuard(["--hooks", both], both);
  record(
    bothHooks.status === 0 && bothHooks.stderr === "" && bothHooks.stdout.startsWith("hooks wired:"),
    "both configured: --hooks passes cleanly",
    JSON.stringify({ status: bothHooks.status, stdout: bothHooks.stdout, stderr: bothHooks.stderr }),
  );
  runGit(both, ["config", "core.hooksPath", path.join(both, "missing-hooks")]);
  const badHooks = runGuard(["--hooks", both], both);
  record(
    badHooks.status === 1 &&
      badHooks.stderr === "" &&
      badHooks.stdout.trim().split("\n").length === 1 &&
      badHooks.stdout.startsWith("FAIL: core.hooksPath"),
    "both configured with broken hooksPath: --hooks prints one FAIL line and exits 1 with no stack trace",
    JSON.stringify({ status: badHooks.status, stdout: badHooks.stdout, stderr: badHooks.stderr }),
  );
});

// A complete package copy inside a temp enclosing repo. The copied gate resolves the
// enclosing repo from its own location, so the spawned gate inspects the copy, never the
// real checkout. Temp repos are created with git init -b and cleaned with the workspace dir.
function tempPackageCopy(outer, name) {
  const pkg = path.join(outer, name);
  fs.cpSync(fileURLToPath(new URL("..", import.meta.url)), pkg, {
    recursive: true,
    // `.pi` is the workspace's factory state, not the package's: a self-hosted checkout carries
    // its own .pi/factory.json, and copying it would give the temp package a recorded identity
    // that its commits do not match. The copy is a package only.
    filter: (src) => path.basename(src) !== ".git" && path.basename(src) !== ".pi",
  });
  runGit(pkg, ["init", "-q", "-b", "main"]);
  runGit(pkg, ["config", "user.name", "Test Dev"]);
  runGit(pkg, ["config", "user.email", "dev@example.com"]);
  runGit(pkg, ["config", "core.hooksPath", path.join(pkg, "scripts", "hooks")]);
  runGit(pkg, ["add", "-A"]);
  runGit(pkg, ["commit", "-q", "-m", "feat(factory): seed the package"]);
  return pkg;
}

test("a temp package copy carries no workspace .pi state", async () => {
  if (process.env.FACTORY_GATE_NESTED) return; // the gate's nested tool run must not respawn the gate
  const outer = workspace();
  runGit(outer, ["init", "-q", "-b", "main"]);
  runGit(outer, ["config", "user.name", "Test Dev"]);
  runGit(outer, ["config", "user.email", "dev@example.com"]);
  seedIdentity(outer);
  const pkg = tempPackageCopy(outer, "pkg");
  record(fs.existsSync(path.join(pkg, "package.json")), "the copy is still a package", "package.json missing");
  record(!fs.existsSync(path.join(pkg, ".pi")), "the copy carries no workspace .pi directory", "copied .pi");
  // A self-hosted checkout records its identity in .pi/factory.json; copying it would give the
  // temp package an identity its own Test Dev commits do not carry, failing exactly three cases.
  record(
    !fs.existsSync(path.join(pkg, ".pi", "factory.json")),
    "the copy carries no recorded workspace identity",
    "copied factory.json",
  );
});

test("the gate checks the enclosing repo and names a bypassed commit there", async () => {
  if (process.env.FACTORY_GATE_NESTED) return; // the gate's nested tool run must not respawn the gate
  const roleEnv = {
    GIT_AUTHOR_NAME: "factory-head",
    GIT_AUTHOR_EMAIL: "head@factory.local",
    GIT_COMMITTER_NAME: "factory-head",
    GIT_COMMITTER_EMAIL: "head@factory.local",
  };
  const gate = (pkg) => path.join(pkg, "scripts", "verify-factory.sh");
  const spawnGate = (pkg) =>
    spawnSync("bash", [gate(pkg)], {
      encoding: "utf8",
      cwd: pkg,
      env: { ...cleanEnv(), FACTORY_GATE_NESTED: "1" },
    });

  // Bad sibling: the enclosing repo's branch carries a --no-verify role commit.
  const badOuter = workspace();
  runGit(badOuter, ["init", "-q", "-b", "main"]);
  runGit(badOuter, ["config", "user.name", "Test Dev"]);
  runGit(badOuter, ["config", "user.email", "dev@example.com"]);
  seedIdentity(badOuter);
  const badPkg = tempPackageCopy(badOuter, "pkg");
  runGit(badOuter, ["config", "core.hooksPath", path.join(badPkg, "scripts", "hooks")]);
  fs.writeFileSync(path.join(badOuter, "seed.txt"), "s\n");
  runGit(badOuter, ["add", "seed.txt"]);
  runGit(badOuter, ["commit", "-q", "-m", "feat(factory): seed"]);
  runGit(badOuter, ["checkout", "-q", "-b", "lane"]);
  fs.writeFileSync(path.join(badOuter, "sneak.txt"), "x\n");
  runGit(badOuter, ["add", "sneak.txt"]);
  runGit(badOuter, ["commit", "-q", "--no-verify", "-m", "feat(factory): sneak a commit"], roleEnv);
  const badGate = spawnGate(badPkg);
  record(badGate.status !== 0, "the gate fails when the enclosing repo carries a bypassed commit", `status ${badGate.status}`);
  record(
    badGate.stdout.includes("FAIL: enclosing pre-merge range check"),
    "the gate fails the enclosing range check",
    badGate.stdout.slice(-400),
  );
  record(badGate.stdout.includes("factory-head"), "the gate names the enclosing repo's offending identity", badGate.stdout.slice(-400));

  // Clean sibling: the enclosing repo's branch holds only hook-passing commits.
  const cleanOuter = workspace();
  runGit(cleanOuter, ["init", "-q", "-b", "main"]);
  runGit(cleanOuter, ["config", "user.name", "Test Dev"]);
  runGit(cleanOuter, ["config", "user.email", "dev@example.com"]);
  seedIdentity(cleanOuter);
  const cleanPkg = tempPackageCopy(cleanOuter, "pkg");
  runGit(cleanOuter, ["config", "core.hooksPath", path.join(cleanPkg, "scripts", "hooks")]);
  fs.writeFileSync(path.join(cleanOuter, "seed.txt"), "s\n");
  runGit(cleanOuter, ["add", "seed.txt"]);
  runGit(cleanOuter, ["commit", "-q", "-m", "feat(factory): seed"]);
  const cleanGate = spawnGate(cleanPkg);
  record(cleanGate.status === 0, "the gate passes when the enclosing repo is clean", `status ${cleanGate.status}`);
  record(cleanGate.stdout.includes("PASS: enclosing hook wiring check"), "the clean sibling passes the enclosing hook check", cleanGate.stdout.slice(-300));
  record(cleanGate.stdout.includes("PASS: enclosing pre-merge range check"), "the clean sibling passes the enclosing range check", cleanGate.stdout.slice(-300));
  record(
    cleanGate.stdout.includes("PASS: pre-merge range check (range clean: no commits in range)"),
    "a resolved base with zero commits stays a pass",
    cleanGate.stdout.slice(-300),
  );
});

test("the gate counts commits against a resolved local base when no remote exists", async () => {
  if (process.env.FACTORY_GATE_NESTED) return; // the gate's nested tool run must not respawn the gate
  const outer = workspace();
  runGit(outer, ["init", "-q", "-b", "main"]);
  runGit(outer, ["config", "user.name", "Test Dev"]);
  runGit(outer, ["config", "user.email", "dev@example.com"]);
  seedIdentity(outer);
  const pkg = tempPackageCopy(outer, "pkg");
  runGit(outer, ["config", "core.hooksPath", path.join(pkg, "scripts", "hooks")]);
  fs.writeFileSync(path.join(outer, "seed.txt"), "s\n");
  runGit(outer, ["add", "seed.txt"]);
  runGit(outer, ["commit", "-q", "-m", "feat(factory): seed"]);
  // Package work ahead of local main with no remote at all: the base must resolve to main,
  // so the range is main..work and the gate must count the two commits, not measure nothing.
  runGit(pkg, ["checkout", "-q", "-b", "work"]);
  fs.writeFileSync(path.join(pkg, "a.txt"), "a\n");
  runGit(pkg, ["add", "a.txt"]);
  runGit(pkg, ["commit", "-q", "-m", "feat(factory): first ahead"]);
  fs.writeFileSync(path.join(pkg, "b.txt"), "b\n");
  runGit(pkg, ["add", "b.txt"]);
  runGit(pkg, ["commit", "-q", "-m", "feat(factory): second ahead"]);
  const gate = spawnSync("bash", [path.join(pkg, "scripts", "verify-factory.sh")], {
    encoding: "utf8",
    cwd: pkg,
    env: { ...cleanEnv(), FACTORY_GATE_NESTED: "1" },
  });
  record(gate.status === 0, "the gate passes with a resolved local base", `status ${gate.status}`);
  record(
    gate.stdout.includes("PASS: pre-merge range check (range clean: 2 commit(s) checked)"),
    "the range check counts the commits ahead of local main, not an empty range",
    gate.stdout.slice(-600),
  );
});

test("an unresolvable base skips the range check instead of passing it", async () => {
  if (process.env.FACTORY_GATE_NESTED) return; // the gate's nested tool run must not respawn the gate
  const outer = workspace();
  runGit(outer, ["init", "-q", "-b", "work"]);
  runGit(outer, ["config", "user.name", "Test Dev"]);
  runGit(outer, ["config", "user.email", "dev@example.com"]);
  seedIdentity(outer);
  const pkg = tempPackageCopy(outer, "pkg");
  runGit(outer, ["config", "core.hooksPath", path.join(pkg, "scripts", "hooks")]);
  fs.writeFileSync(path.join(outer, "seed.txt"), "s\n");
  runGit(outer, ["add", "seed.txt"]);
  runGit(outer, ["commit", "-q", "-m", "feat(factory): seed"]);
  // Package repo with commits and no main/master and no remote: no base branch resolves.
  runGit(pkg, ["checkout", "-q", "-b", "work"]);
  runGit(pkg, ["branch", "-D", "main"]);
  fs.writeFileSync(path.join(pkg, "a.txt"), "a\n");
  runGit(pkg, ["add", "a.txt"]);
  runGit(pkg, ["commit", "-q", "-m", "feat(factory): only ahead"]);
  const gate = spawnSync("bash", [path.join(pkg, "scripts", "verify-factory.sh")], {
    encoding: "utf8",
    cwd: pkg,
    env: { ...cleanEnv(), FACTORY_GATE_NESTED: "1" },
  });
  record(gate.status === 0, "the gate still passes overall when no base branch resolves", `status ${gate.status}`);
  record(
    gate.stdout.includes(
      "SKIP: pre-merge range check: no base branch (origin/HEAD, origin/main, origin/master, main, master) to measure",
    ),
    "an unresolvable package base prints SKIP",
    gate.stdout.slice(-800),
  );
  record(
    !gate.stdout.includes("PASS: pre-merge range check"),
    "an unresolvable package base never claims a clean range",
    gate.stdout.slice(-800),
  );
  record(
    gate.stdout.includes("SKIP: enclosing pre-merge range check: no base branch"),
    "an unresolvable enclosing base prints SKIP too",
    gate.stdout.slice(-800),
  );
});

test("check-commits.sh range-checks lane commits against a local base", async () => {
  const repo = tempGitRepo(); // no remote, so the base must resolve to local main
  runGit(repo, ["config", "core.hooksPath", TRACKED_HOOKS]);
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  runGit(repo, ["checkout", "-q", "-b", "lane"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  runGit(repo, ["add", "a.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): first lane commit"]);
  fs.writeFileSync(path.join(repo, "b.txt"), "b\n");
  runGit(repo, ["add", "b.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): second lane commit"]);
  const res = spawnSync("bash", [CHECK_COMMITS, repo], { encoding: "utf8", env: cleanEnv() });
  record(res.status === 0, "check-commits.sh exits 0 over a clean lane range", `status ${res.status}`);
  record(
    res.stdout.includes("range clean: 2 commit(s) checked"),
    "the range check counts the two commits ahead of local main",
    res.stdout,
  );
  record(res.stdout.includes("hooks wired"), "the hook wiring check passes", res.stdout);
});

test("check-commits.sh fails a bypassed identity and names the offender", async () => {
  const repo = tempGitRepo();
  runGit(repo, ["config", "core.hooksPath", TRACKED_HOOKS]);
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  runGit(repo, ["checkout", "-q", "-b", "lane"]);
  const roleEnv = {
    GIT_AUTHOR_NAME: "factory-head",
    GIT_AUTHOR_EMAIL: "head@factory.local",
    GIT_COMMITTER_NAME: "factory-head",
    GIT_COMMITTER_EMAIL: "head@factory.local",
  };
  fs.writeFileSync(path.join(repo, "sneak.txt"), "x\n");
  runGit(repo, ["add", "sneak.txt"]);
  runGit(repo, ["commit", "-q", "--no-verify", "-m", "feat(factory): sneak a commit"], roleEnv);
  const res = spawnSync("bash", [CHECK_COMMITS, repo], { encoding: "utf8", env: cleanEnv() });
  record(res.status !== 0, "check-commits.sh exits 1 over a bypassed identity", `status ${res.status}`);
  record(res.stdout.includes("factory-head"), "the failure names the offending identity", res.stdout);
});

test("check-commits.sh fails an undeclared scope in a custom-scope workspace", async () => {
  const repo = tempGitRepo();
  const cfg = path.join(repo, ".pi", "factory.json");
  const seeded = readJson(cfg);
  fs.writeFileSync(cfg, `${JSON.stringify({ ...seeded, commitScopes: ["api"] }, null, 2)}\n`);
  runGit(repo, ["config", "core.hooksPath", TRACKED_HOOKS]);
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(api): seed"]);
  runGit(repo, ["checkout", "-q", "-b", "lane"]);
  fs.writeFileSync(path.join(repo, "sneak.txt"), "x\n");
  runGit(repo, ["add", "sneak.txt"]);
  runGit(repo, ["commit", "-q", "--no-verify", "-m", "feat(ui): outside the set"]);
  const res = spawnSync("bash", [CHECK_COMMITS, repo], { encoding: "utf8", env: cleanEnv() });
  record(res.status !== 0, "check-commits.sh exits 1 over an undeclared scope", `status ${res.status}`);
  record(res.stdout.includes('scope "ui" is outside'), "the failure names the offending scope", res.stdout);
  record(res.stdout.includes("api"), "the failure names the declared set", res.stdout);
});

test("check-commits.sh skips with no base and claims no clean range", async () => {
  const repo = tempGitRepo();
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  runGit(repo, ["checkout", "-q", "-b", "work"]);
  runGit(repo, ["branch", "-D", "main"]);
  const res = spawnSync("bash", [CHECK_COMMITS, repo], { encoding: "utf8", env: cleanEnv() });
  record(res.status === 0, "check-commits.sh exits 0 when no base resolves", `status ${res.status}`);
  record(
    res.stdout.includes("SKIP: no base branch (origin/HEAD, origin/main, origin/master, main, master) to measure"),
    "the no-base SKIP line is exact",
    res.stdout,
  );
  record(!res.stdout.includes("range clean"), "a skipped range never claims a clean range", res.stdout);
});

test("check-commits.sh skips with no HEAD commit", async () => {
  const repo = tempGitRepo();
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  runGit(repo, ["checkout", "-q", "--orphan", "work"]);
  const res = spawnSync("bash", [CHECK_COMMITS, repo], { encoding: "utf8", env: cleanEnv() });
  record(res.status === 0, "check-commits.sh exits 0 when HEAD has no commit", `status ${res.status}`);
  record(res.stdout.includes("SKIP: no HEAD commit to measure"), "the unborn-HEAD SKIP line is printed", res.stdout);
  record(!res.stdout.includes("range clean"), "an unborn HEAD never claims a clean range", res.stdout);
});

test("check-commits.sh defaults the repo argument to the cwd", async () => {
  const repo = tempGitRepo();
  runGit(repo, ["config", "core.hooksPath", TRACKED_HOOKS]);
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  const res = spawnSync("bash", [CHECK_COMMITS], { encoding: "utf8", cwd: repo, env: cleanEnv() });
  record(res.status === 0, "check-commits.sh works with no repo argument", `status ${res.status}`);
  record(res.stdout.includes("range clean: no commits in range"), "the cwd-default run measures the repo", res.stdout);
});

test("missing pi-subagents prerequisite is caught at setup and launchAgent", async () => {
  const dir = workspace();
  fakeRepo(dir);
  const logs = await withLogs(async () => {
    const { run } = harness(dir, { hostTools: ["read", "bash", "edit", "write"] });
    await run("setup-factory");
  });
  const text = logs.join("\n");
  record(text.includes("pi install npm:pi-subagents"), "setup names the exact pi-subagents install command when missing", text);
  record(!fs.existsSync(path.join(dir, ".pi", "factory.json")), "setup does not write factory.json when pi-subagents is missing", String(fs.existsSync(path.join(dir, ".pi", "factory.json"))));

  // With subagent present, setup succeeds normally.
  const okLogs = await withLogs(async () => {
    const { run } = harness(dir, { hostTools: ["read", "bash", "subagent"] });
    await run("setup-factory");
  });
  record(fs.existsSync(path.join(dir, ".pi", "factory.json")), "setup succeeds once subagent tool is present", okLogs.join("\n"));

  // Update mode flags missing pi-subagents in "Still needs a human".
  const updLogs = await withLogs(async () => {
    const { run } = harness(dir, { hostTools: ["read", "bash"] });
    await run("setup-factory");
  });
  const updText = updLogs.join("\n");
  record(updText.includes("pi install npm:pi-subagents"), "update mode flags missing pi-subagents", updText);
  record(updText.includes("Still needs a human:") && updText.includes("pi-subagents"), "update mode lists missing pi-subagents as needing a human", updText);

  // launchAgent refuses cleanly when subagent is absent from host tools, without opening a role session.
  const dir2 = workspace();
  fakeVerify(dir2);
  const { call: callMissing } = harness(dir2, { hostTools: ["read", "bash"] });
  await callMissing("planVerdict", { taskId: "sub1", size: "small", why: "prereq test" });
  const refused = await callMissing("launchAgent", { taskId: "sub1", role: "builder", task: "build" });
  record(refused.includes("Refused:") && refused.includes("pi install npm:pi-subagents"), "launchAgent refuses with the install command when subagent is missing", refused);
  record(!refused.includes("directly with the subagent tool"), "launchAgent does not tell the head to call a missing subagent tool", refused);
  const taskAfter = await readTaskFile(dir2, "sub1");
  record((taskAfter.sessions ?? []).length === 0, "refused missing-prerequisite launch opens no role session", JSON.stringify(taskAfter.sessions));

  // Even when a host does not expose getAllTools, a raw "Tool subagent not found" error becomes actionable.
  const dir3 = workspace();
  fakeVerify(dir3);
  const { call: callRaw } = harness(dir3, { subagentError: "Tool subagent not found" });
  await callRaw("planVerdict", { taskId: "sub2", size: "small", why: "raw error test" });
  const rawOut = await callRaw("launchAgent", { taskId: "sub2", role: "builder", task: "build" });
  record(rawOut.includes("pi install npm:pi-subagents"), "raw Tool subagent not found turns into install guidance", rawOut);
  record(!rawOut.includes("directly with the subagent tool"), "raw Tool subagent not found never tells the head to call the missing tool", rawOut);
});

test("model-only subagent tool falls through to direct-launch handoff and latches", async () => {
  // Real Pi with pi-subagents installed: `subagent` is present in pi.getAllTools() with
  // exposure "model-only", so ctx.executeTool("subagent", ...) fails with "Tool subagent not found".
  // launchAgent must NOT misreport pi-subagents as missing: it must latch childLaunchFails and
  // return the direct-launch handoff with role brief, lane path, commit protocol, verifier skill, and skill scoping.
  const dir = workspace();
  fakeVerify(dir);
  const lanes = new Set();
  const { call, subagentCalls } = harness(dir, {
    hostTools: ["read", "bash", "subagent"],
    subagentError: "Tool subagent not found",
    bashResult: laneStub(lanes),
  });
  await call("planVerdict", { taskId: "mo1", size: "small", why: "model-only handoff probe" });
  await call("ensureWorktree", { taskId: "mo1" });
  const lanePath = path.join(dir, ".pi", "factory", "worktrees", "mo1");

  const first = await call("launchAgent", { taskId: "mo1", role: "builder", task: "implement feature" });
  record(
    !/Missing prerequisite: the "subagent" tool is not installed/i.test(first),
    "model-only Tool subagent not found does not falsely claim pi-subagents is missing",
    first.slice(0, 240),
  );
  record(
    first.includes("Nested launch unavailable") && first.includes("directly with the subagent tool"),
    "model-only error falls through to nested-unavailable direct-launch handoff",
    first.slice(0, 240),
  );
  record(first.includes("# Builder") && first.includes("Assignment: implement feature"), "handoff carries the composed builder role brief", first.slice(-200));
  record(first.includes(lanePath), "handoff carries the recorded lane path", first.slice(0, 400));
  record(first.includes(`cwd=${JSON.stringify(lanePath)}`), "handoff instructs cwd set to the live lane", first.slice(0, 300));
  record(
    first.includes('options={"skill":["reuse-first","model-the-domain","diagnose-fix","prototype-variants"]}'),
    "handoff instructs options.skill matching pi-subagents 0.90.0 schema",
    first.slice(0, 300),
  );
  record(first.includes("skills/commit-protocol/SKILL.md"), "handoff carries the commit protocol path", first.slice(0, 500));

  // Second launch in the same scope must latch (no second nested executeTool("subagent") attempt)
  // and deliver the verifier skill path in its handoff.
  const attemptsAfterFirst = subagentCalls.filter((c) => c.name === "subagent").length;
  const second = await call("launchAgent", { taskId: "mo1", role: "verifier", task: "verify feature" });
  record(
    subagentCalls.filter((c) => c.name === "subagent").length === attemptsAfterFirst,
    "model-only failure latches childLaunchFails so subsequent launches skip nested executeTool",
    `before=${attemptsAfterFirst} after=${subagentCalls.filter((c) => c.name === "subagent").length}`,
  );
  record(
    !/Missing prerequisite/i.test(second) && second.includes("directly with the subagent tool"),
    "second launch after latch returns direct-launch handoff without false missing error",
    second.slice(0, 240),
  );
  const verifySkillPath = path.join(dir, ".pi", "skills", "verify-app", "SKILL.md");
  record(
    second.includes(`Verification skill: ${verifySkillPath}.`),
    "latched verifier handoff carries the verification skill path",
    second.slice(0, 500),
  );

  // Same guarantee when executeTool throws instead of returning isError.
  const dirThrow = workspace();
  fakeVerify(dirThrow);
  const { call: callThrow, subagentCalls: throwCalls } = harness(dirThrow, {
    hostTools: ["read", "bash", "subagent"],
    subagentError: "Tool subagent not found",
    subagentThrows: true,
  });
  await callThrow("planVerdict", { taskId: "mo2", size: "small", why: "model-only throw probe" });
  const thrown = await callThrow("launchAgent", { taskId: "mo2", role: "reviewer", task: "review feature" });
  record(
    !/Missing prerequisite/i.test(thrown) && thrown.includes("directly with the subagent tool") && thrown.includes("# Reviewer"),
    "thrown model-only Tool subagent not found also hands off with role brief",
    thrown.slice(0, 240),
  );
  const throwAttempts = throwCalls.filter((c) => c.name === "subagent").length;
  await callThrow("launchAgent", { taskId: "mo2", role: "builder", task: "build after throw" });
  record(
    throwCalls.filter((c) => c.name === "subagent").length === throwAttempts,
    "thrown model-only failure also latches childLaunchFails",
    `before=${throwAttempts} after=${throwCalls.filter((c) => c.name === "subagent").length}`,
  );
});

// D2: `.pi/` is ignored through `.git/info/exclude`, never the tracked `.gitignore`, so setup
// leaves the working tree clean and every linked worktree shares the ignore rule. Each case runs
// under isolatedGitEnv so a host global excludes file cannot pre-ignore `.pi/` and mask the write.
function excludePathFor(repo) {
  return path.resolve(repo, runGit(repo, ["rev-parse", "--git-path", "info/exclude"]).trim());
}

function checkIgnored(repo, rel = ".pi/") {
  const res = spawnSync("git", ["-C", repo, "check-ignore", "-q", rel], { encoding: "utf8", env: cleanEnv() });
  return res.status === 0;
}

test("setup-factory ignores .pi/ via .git/info/exclude and leaves the tracked tree clean", async () => withGitEnv(isolatedGitEnv(), async () => {
  const repo = tempGitRepo();
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  fs.writeFileSync(path.join(repo, "app.js"), "export const x = 1;\n");
  runGit(repo, ["add", ".gitignore", "app.js"]);
  runGit(repo, ["commit", "-q", "-m", "chore(app): seed"]);
  fs.rmSync(path.join(repo, ".pi"), { recursive: true, force: true });
  const gitignorePath = path.join(repo, ".gitignore");
  const gitignoreBefore = fs.readFileSync(gitignorePath, "utf8");
  const excludePath = excludePathFor(repo);
  const excludeBefore = fs.readFileSync(excludePath, "utf8");

  const logs = await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });

  record(fs.readFileSync(gitignorePath, "utf8") === gitignoreBefore, "the tracked .gitignore is untouched", fs.readFileSync(gitignorePath, "utf8"));
  const excludeAfter = fs.readFileSync(excludePath, "utf8");
  record(excludeAfter.split(/\r?\n/).includes(".pi/"), ".git/info/exclude gains .pi/", excludeAfter);
  record(excludeAfter.startsWith(excludeBefore), "the exclude file is appended to, not rewritten", excludeAfter);
  record(
    logs.join("\n").includes(`Gitignore: added .pi/ to ${excludePath}`),
    "setup names the exclude file it wrote",
    logs.join("\n"),
  );

  // Fake durable state and evidence under .pi/ must be ignored and must not dirty the tree.
  fs.mkdirSync(path.join(repo, ".pi", "factory", "durable"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".pi", "factory", "durable", "factory.sqlite"), "db");
  fs.mkdirSync(path.join(repo, ".pi", "skills", "verify-app", "evidence"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".pi", "skills", "verify-app", "evidence", "run.log"), "ok\n");
  const status = runGit(repo, ["status", "--porcelain"]);
  record(status === "", "git status is entirely clean after setup and .pi/ state", status);
  record(checkIgnored(repo), "git check-ignore reports .pi/ ignored", "exit nonzero");

  // Second setup (update) is idempotent: no duplicate rule and still a clean tree.
  const updLogs = await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });
  record(fs.readFileSync(excludePath, "utf8") === excludeAfter, "second setup does not duplicate .pi/", fs.readFileSync(excludePath, "utf8"));
  record(updLogs.join("\n").includes("Gitignore: .pi/ already ignored"), "update reports .pi/ already ignored", updLogs.join("\n"));
  record(runGit(repo, ["status", "--porcelain"]) === "", "the update leaves the tree clean", runGit(repo, ["status", "--porcelain"]));
}));

test("setup-factory creates no .gitignore when the repo has none", async () => withGitEnv(isolatedGitEnv(), async () => {
  const repo = tempGitRepo();
  fs.rmSync(path.join(repo, ".pi"), { recursive: true, force: true });
  const logs = await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });
  record(!fs.existsSync(path.join(repo, ".gitignore")), "no .gitignore is created", "created");
  record(fs.readFileSync(excludePathFor(repo), "utf8").split(/\r?\n/).includes(".pi/"), ".git/info/exclude gains .pi/", "missing");
  record(logs.join("\n").includes("Gitignore: added .pi/"), "setup reports adding .pi/", logs.join("\n"));
  record(runGit(repo, ["status", "--porcelain"]) === "", "the tree is clean", runGit(repo, ["status", "--porcelain"]));
  record(checkIgnored(repo), "git check-ignore reports .pi/ ignored", "exit nonzero");
}));

test("setup-factory leaves a pre-existing tracked .gitignore rule and the exclude file untouched", async () => withGitEnv(isolatedGitEnv(), async () => {
  const repo = tempGitRepo();
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n.pi/\n");
  runGit(repo, ["add", ".gitignore"]);
  runGit(repo, ["commit", "-q", "-m", "chore(app): ignore .pi"]);
  fs.rmSync(path.join(repo, ".pi"), { recursive: true, force: true });
  const gitignorePath = path.join(repo, ".gitignore");
  const gitignoreBefore = fs.readFileSync(gitignorePath, "utf8");
  const excludePath = excludePathFor(repo);
  const excludeBefore = fs.readFileSync(excludePath, "utf8");

  const logs = await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });

  record(fs.readFileSync(gitignorePath, "utf8") === gitignoreBefore, "the tracked .gitignore is untouched", fs.readFileSync(gitignorePath, "utf8"));
  record(fs.readFileSync(excludePath, "utf8") === excludeBefore, ".git/info/exclude is untouched", fs.readFileSync(excludePath, "utf8"));
  const text = logs.join("\n");
  record(text.includes("Gitignore: .pi/ already ignored"), "setup reports .pi/ already ignored", text);
  record(text.includes(`${gitignorePath}:2:`), "the reported rule names the tracked .gitignore", text);
  record(runGit(repo, ["status", "--porcelain"]) === "", "the tree is clean", runGit(repo, ["status", "--porcelain"]));
}));

test("setup-factory in a linked worktree writes the shared gitdir exclude and stays clean", async () => withGitEnv(isolatedGitEnv(), async () => {
  const repo = tempGitRepo();
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  fs.rmSync(path.join(repo, ".pi"), { recursive: true, force: true });
  const wt = path.join(workspace(), "lane");
  runGit(repo, ["worktree", "add", "-q", "-b", "lane-branch", wt]);
  const sharedExclude = path.resolve(repo, ".git", "info", "exclude");
  const before = fs.readFileSync(sharedExclude, "utf8");

  const logs = await withLogs(async () => {
    const { run } = harness(wt);
    await run("setup-factory");
  });

  const after = fs.readFileSync(sharedExclude, "utf8");
  record(after.startsWith(before) && after.split(/\r?\n/).includes(".pi/"), "the shared gitdir exclude gains .pi/", after);
  record(logs.join("\n").includes(`Gitignore: added .pi/ to ${sharedExclude}`), "setup names the shared exclude path", logs.join("\n"));
  record(runGit(wt, ["status", "--porcelain"]) === "", "the worktree stays clean", runGit(wt, ["status", "--porcelain"]));
  record(runGit(repo, ["status", "--porcelain"]) === "", "the main checkout stays clean", runGit(repo, ["status", "--porcelain"]));
}));

test("fresh repo bootstraps its own commitScopes so the first commit can use its own scope", async () => {
  const repo = tempGitRepo();
  fs.rmSync(path.join(repo, ".pi"), { recursive: true, force: true });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "@acme/greet-app" }, null, 2));
  fs.writeFileSync(path.join(repo, "README.md"), "# greet-app\n");
  runGit(repo, ["add", "-A"]);
  runGit(repo, ["commit", "-q", "-m", "Initial commit without conventional scope"]);

  const logs = await withLogs(async () => {
    const { run } = harness(repo);
    await run("setup-factory");
  });
  const config = readConfig(repo);
  record(
    JSON.stringify(config.commitScopes) === JSON.stringify(["greet-app", "docs", "chore"]),
    "fresh setup derives starter commitScopes from package.json unscoped name",
    JSON.stringify(config.commitScopes),
  );
  const text = logs.join("\n");
  record(
    text.includes("bootstrapped starter set greet-app, docs, chore") && text.includes(".pi/factory.json"),
    "fresh setup prints the bootstrapped scopes and where to edit them",
    text,
  );

  // The very first commit with the repo's own scope passes the commit guard hook.
  fs.writeFileSync(path.join(repo, "MSG"), "feat(greet-app): add greet function\n");
  const ok = runGuard(["--message-file", path.join(repo, "MSG")], repo);
  record(ok.status === 0, "the repo's own bootstrapped scope passes the commit guard", ok.stdout);

  // Meanwhile the factory's own default scope is not forced onto the app repo.
  fs.writeFileSync(path.join(repo, "MSG"), "feat(factory): wrong scope for app\n");
  const bad = runGuard(["--message-file", path.join(repo, "MSG")], repo);
  record(bad.status !== 0, "the factory default scope does not hijack the app repo", bad.stdout);

  // Interactive UI input lets the user specify custom scopes on first setup.
  const repo2 = tempGitRepo();
  fs.rmSync(path.join(repo2, ".pi"), { recursive: true, force: true });
  fs.writeFileSync(path.join(repo2, "README.md"), "# custom\n");
  runGit(repo2, ["add", "-A"]);
  runGit(repo2, ["commit", "-q", "-m", "init"]);
  await withLogs(async () => {
    const { run, ctx } = harness(repo2, { hasUI: true, confirm: true });
    ctx.ui.input = async () => "api, web, docs";
    await run("setup-factory");
  });
  record(
    JSON.stringify(readConfig(repo2).commitScopes) === JSON.stringify(["api", "web", "docs"]),
    "interactive setup records user-entered commitScopes on bootstrap",
    JSON.stringify(readConfig(repo2).commitScopes),
  );
});

// A fake git that owns a set of worktree lanes. Answers the LANE diagnosis the factory asks
// for, answers the WT markers on add, registers lanes on add, and drops them on remove.
// `branches` carries a branch with a tip but no lane, for the resume path; real worktree state
// (different branches, other repositories) is covered by the real-git cases, not this stub.
function laneStub(
  lanes = new Set(),
  { base = "master", check = null, branches = new Map(), head = "1111111111111111111111111111111111111111", baseCommit = "2222222222222222222222222222222222222222" } = {},
) {
  const runCheck = check || ((command) => defaultBashResult(command));
  const branchOf = new Map();
  return (command) => {
    const text = String(command ?? "");
    if (text.includes("printf 'CHECK:")) return runCheck(command);
    if (text.includes("printf 'LANE:")) {
      const lane = text.match(/LANE='([^']+)'/)?.[1] ?? "";
      const branch = text.match(/BR='([^']+)'/)?.[1] ?? "";
      const explicit = text.match(/BASE='([^']*)'/);
      const resolved = explicit ? explicit[1] : base;
      const defaultLine = `DEFAULTBASE:${resolved}\n`;
      if (lanes.has(lane))
        return `${defaultLine}LANE:live\nBRANCH:${branchOf.get(lane) ?? branch}\nHEAD:${head}`;
      if (branches.has(branch)) return `${defaultLine}LANE:missing\nTIP:${branches.get(branch)}\nSLOT:`;
      return `${defaultLine}LANE:missing\nTIP:\nSLOT:`;
    }
    if (!text.includes("worktree")) return defaultBashResult(command);
    // Match add before remove: both commands contain "worktree".
    const add = text.match(/worktree add '([^']+)' (-B )?'([^']+)'/);
    if (add) {
      const explicit = text.match(/BASE='([^']*)'/);
      const resolved = explicit ? explicit[1] : base;
      if (!resolved) return "WT:no-base";
      if (lanes.has(add[1])) return `WT:exists:${resolved}`;
      lanes.add(add[1]);
      branchOf.set(add[1], add[3]);
      return `WT:0:${resolved}\nWTBASE:${baseCommit}\nWTTIP:${head}\nPreparing worktree (new branch '${add[3]}')`;
    }
    const remove = text.match(/worktree remove --force '([^']+)'/);
    if (remove) {
      lanes.delete(remove[1]);
      branchOf.delete(remove[1]);
      return `Removing ${remove[1]}`;
    }
    return defaultBashResult(command);
  };
}

for (const { name, fn } of cases) {
  console.log(`# case: ${name}`);
  try {
    await fn();
  } catch (error) {
    record(false, `${name} threw`, error.message);
  }
}

console.log("---");
console.log(`${pass} passed, ${fail} failed`);
if (fail === 0 && !process.env.KEEP_ARTIFACTS) {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
} else {
  console.log(`artifacts: ${dirs.join(" ")}`);
}
process.exit(fail === 0 ? 0 : 1);
