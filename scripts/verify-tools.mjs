#!/usr/bin/env node
// Deterministic gate: calls the real tool handlers with a stub ctx. No model in the loop.
import * as fs from "node:fs";
import * as nodeModule from "node:module";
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
const DURABLE_PACKAGES = ["pi-durable", "pi-ai", "chord", "pi-schema", "pi-telemetry"];

/**
 * A temp package copy carrying the real extension, agents, skills, and scripts, with a
 * node_modules that resolves typebox from the host and the durable store from this package.
 * `{ durable: false }` builds the same sandbox without pi-durable, to prove the tools fail
 * closed with the install line instead of writing JSON.
 */
function findTypeboxDir() {
  const piAgentDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
  const candidates = [
    ...String(process.env.FACTORY_HOST_MODULES || "").split(":"),
    path.join(PACKAGE_ROOT, "node_modules"),
    path.join(piAgentDir, "npm", "node_modules"),
    path.join(os.homedir(), ".pi", "agent", "npm", "node_modules"),
  ];
  const piBin = spawnSync("which", ["pi"], { encoding: "utf8" });
  if (piBin.status === 0) {
    const binPath = piBin.stdout.trim().split("\n")[0];
    if (binPath && fs.existsSync(binPath)) {
      let cur = path.dirname(fs.realpathSync(binPath));
      while (cur !== path.dirname(cur)) {
        candidates.push(path.join(cur, "node_modules"));
        cur = path.dirname(cur);
      }
    }
  }
  for (const base of candidates) {
    if (base && fs.existsSync(path.join(base, "typebox"))) return path.join(base, "typebox");
  }
  return null;
}

let typeboxHookInstalled = false;
function ensureTypeboxResolveHook(typeboxDir) {
  if (typeboxHookInstalled || !typeboxDir || typeof nodeModule.registerHooks !== "function") return;
  const resolvedRoot = fs.realpathSync(typeboxDir);
  const parentURL = pathToFileURL(path.join(resolvedRoot, "package.json")).href;
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "typebox" || specifier.startsWith("typebox/")) {
        try {
          return nextResolve(specifier, context);
        } catch {
          return nextResolve(specifier, { ...context, parentURL });
        }
      }
      return nextResolve(specifier, context);
    },
  });
  typeboxHookInstalled = true;
}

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
  const typeboxDir = findTypeboxDir();
  if (!typeboxDir) throw new Error("cannot find typebox in package or host module dirs (set FACTORY_HOST_MODULES or run npm install)");
  const modules = path.join(dir, "node_modules");
  fs.mkdirSync(modules, { recursive: true });
  fs.symlinkSync(typeboxDir, path.join(modules, "typebox"), "dir");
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
    sessionManager: {
      getBranch: () => entries,
      getEntries: () => entries,
      ...(ui.sessionId ? { getSessionId: () => ui.sessionId } : {}),
    },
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
              ? await ui.bashResult(args?.command)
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

// A two-axis cold-review payload. Approval requires both axes; a combined `ok` alone is refused.
function axes({ standards = true, spec = true, standardsFindings = "standards clean at app.tsx:1", specFindings = "spec clean: matches the brief" } = {}) {
  return {
    standards: { ok: standards, findings: standardsFindings },
    spec: { ok: spec, findings: specFindings },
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

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test("fake-nesting role machinery is deleted and cold review is registered", async () => {
  const dir = workspace();
  const { tools } = harness(dir);
  record(!tools.has("launchAgent"), "launchAgent tool is deleted", [...tools.keys()].join(","));
  record(!tools.has("recordApproval"), "recordApproval tool is deleted", [...tools.keys()].join(","));
  record(tools.has("recordReview"), "recordReview tool is registered", [...tools.keys()].join(","));
  record(tools.has("canMerge") && tools.has("mergeTask") && tools.has("runCheck"), "core gate tools remain registered", [...tools.keys()].join(","));
});

test("cold review refuses approval from the author session and accepts a distinct fresh reviewer session", async () => {
  const dir = workspace();
  const author = harness(dir, { sessionId: "session-author-1" });
  const reviewer = harness(dir, { sessionId: "session-reviewer-2" });

  await author.call("planVerdict", { taskId: "cr1", size: "small", why: "cold review enforcement" });
  await author.call("setStatus", { taskId: "cr1", status: "reviewing", commit: "abcdef1" });

  const selfImplicit = await author.call("recordReview", { taskId: "cr1", commit: "abcdef1", ok: true });
  record(
    selfImplicit.startsWith("Refused:") && selfImplicit.includes("matches the author session"),
    "recordReview refuses self-approval from the author's own session",
    selfImplicit,
  );
  const selfExplicit = await reviewer.call("recordReview", {
    taskId: "cr1",
    commit: "abcdef1",
    ok: true,
    reviewerSessionId: "session-author-1",
  });
  record(
    selfExplicit.startsWith("Refused:") && selfExplicit.includes("matches the author session"),
    "recordReview refuses an explicit reviewerSessionId equal to the author session",
    selfExplicit,
  );
  const noSession = await harness(dir).call("recordReview", { taskId: "cr1", commit: "abcdef1", ok: true });
  record(
    noSession.startsWith("Refused:") && noSession.includes("requires a reviewerSessionId"),
    "recordReview refuses a verdict with no reviewerSessionId",
    noSession,
  );

  // Even if a self-review somehow landed directly in the ledger, canMerge and mergeTask refuse it.
  await durableOf(mod).updateTask(dir, "cr1", (t) => {
    t.review = {
      commit: "abcdef1",
      ok: true,
      reviewerSessionId: "session-author-1",
      at: new Date().toISOString(),
      ...axes(),
    };
  });
  const forgedGate = await author.call("canMerge", { taskId: "cr1" });
  record(
    forgedGate.includes("came from the author session (session-author-1)"),
    "canMerge refuses a ledger review whose session matches the author session",
    forgedGate,
  );
  const forgedMerge = await author.call("mergeTask", { taskId: "cr1" });
  record(
    forgedMerge.includes("came from the author session (session-author-1)"),
    "mergeTask refuses a merge whose approval came from the author session",
    forgedMerge,
  );

  const rejected = await reviewer.call("recordReview", {
    taskId: "cr1",
    commit: "abcdef1",
    ok: false,
    ...axes(),
    summary: "missing edge test",
  });
  record(rejected.includes("ok=false") && rejected.includes("session-reviewer-2"), "cold reviewer can record ok=false", rejected);
  const failGate = await author.call("canMerge", { taskId: "cr1" });
  record(failGate.includes("failing cold review verdict (ok=false)"), "ok=false cold review blocks merge", failGate);

  const approved = await reviewer.call("recordReview", {
    taskId: "cr1",
    commit: "abcdef1",
    ok: true,
    ...axes(),
    summary: "Standards PASS, Spec PASS, Verify PASS",
  });
  record(approved.includes("ok=true") && approved.includes("session-reviewer-2"), "cold reviewer approves exact commit", approved);
  const passed = await author.call("canMerge", { taskId: "cr1" });
  record(
    passed.includes('Task "cr1" meets the merge gate at abcdef1') && passed.includes("session-reviewer-2"),
    "canMerge passes with a cold review from a distinct session",
    passed,
  );
});

test("two-axis cold review gates approval and names the failing axis", async () => {
  const dir = workspace();
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "factory.json"), JSON.stringify({ scopeDir: dir }));
  const head = harness(dir, { sessionId: "head-two-axis", hasUI: true });
  const reviewer = harness(dir, { sessionId: "reviewer-two-axis" });
  await head.call("planVerdict", { taskId: "tx1", size: "small", why: "two-axis gate" });
  await head.call("setStatus", { taskId: "tx1", status: "reviewing", commit: "abcdef1" });

  // A single combined approval without axes is refused and records nothing.
  const combined = await reviewer.call("recordReview", {
    taskId: "tx1",
    commit: "abcdef1",
    ok: true,
    reviewerSessionId: "reviewer-two-axis",
    summary: "looks fine",
  });
  record(
    combined.startsWith("Refused:") && combined.includes("single combined approval is not enough"),
    "recordReview refuses a combined approval without per-axis verdicts",
    combined,
  );
  record((await readTaskFile(dir, "tx1")).review === null, "the refused combined approval records nothing", "review stored");
  const noReviewGate = await head.call("canMerge", { taskId: "tx1" });
  record(noReviewGate.includes("lacks a cold review verdict"), "the gate still lacks a cold review after the refusal", noReviewGate);

  // A bare rejection is still recordable, and it never approves.
  const legacyReject = await reviewer.call("recordReview", {
    taskId: "tx1",
    commit: "abcdef1",
    ok: false,
    reviewerSessionId: "reviewer-two-axis",
  });
  record(legacyReject.includes("ok=false"), "a bare ok=false rejection is recorded", legacyReject);
  const legacyGate = await head.call("canMerge", { taskId: "tx1" });
  record(
    legacyGate.includes("lacks separate Standards and Spec axis verdicts"),
    "a bare rejection never approves",
    legacyGate,
  );

  // Empty findings on an approving axis are refused.
  const emptyFindings = await reviewer.call("recordReview", {
    taskId: "tx1",
    commit: "abcdef1",
    ok: true,
    reviewerSessionId: "reviewer-two-axis",
    standards: { ok: true, findings: "   " },
    spec: { ok: true, findings: "requirement 1 covered" },
  });
  record(
    emptyFindings.startsWith("Refused:") &&
      emptyFindings.includes("cold review requires non-empty findings/evidence for both standards and spec"),
    "an approving axis with empty findings is refused",
    emptyFindings,
  );
  const emptyFindingsReject = await reviewer.call("recordReview", {
    taskId: "tx1",
    commit: "abcdef1",
    ok: false,
    reviewerSessionId: "reviewer-two-axis",
    standards: { ok: true, findings: "   " },
    spec: { ok: true, findings: "requirement 1 covered" },
  });
  record(
    emptyFindingsReject.startsWith("Refused:") &&
      emptyFindingsReject.includes("cold review requires non-empty findings/evidence for both standards and spec"),
    "a rejection with an empty axis gets the same non-empty-findings refusal",
    emptyFindingsReject,
  );

  // Both axes pass: approval is recorded with both sections separated.
  const both = await reviewer.call("recordReview", {
    taskId: "tx1",
    commit: "abcdef1",
    ok: true,
    reviewerSessionId: "reviewer-two-axis",
    standards: { ok: true, findings: "clean: app.ts:10 matches the named shape" },
    spec: { ok: true, findings: "requirement 1 covered by app.test.ts:3" },
  });
  record(
    both.includes("ok=true") && both.includes("### STANDARDS (PASS)") && both.includes("### SPEC (PASS)"),
    "both passing axes record an approval with separate sections",
    both,
  );
  const storedPass = await readTaskFile(dir, "tx1");
  record(
    storedPass.review?.ok === true &&
      storedPass.review?.standards?.ok === true &&
      storedPass.review?.spec?.ok === true &&
      storedPass.review?.summary?.includes("### STANDARDS (PASS)") &&
      storedPass.review?.summary?.includes("### SPEC (PASS)"),
    "the ledger carries both axes and both sections",
    JSON.stringify(storedPass.review),
  );
  const passGate = await head.call("canMerge", { taskId: "tx1" });
  record(passGate.includes("meets the merge gate"), "both passing axes satisfy the merge gate", passGate);

  // Standards fails while Spec passes: a caller's ok:true cannot turn it into an approval.
  const standardsFail = await reviewer.call("recordReview", {
    taskId: "tx1",
    commit: "abcdef1",
    ok: true,
    reviewerSessionId: "reviewer-two-axis",
    standards: { ok: false, findings: "app.ts:12 dead code" },
    spec: { ok: true, findings: "requirement 1 covered" },
  });
  record(
    standardsFail.includes("ok=false") && standardsFail.includes("Approval withheld: standards=FAIL spec=PASS"),
    "standards FAIL with spec PASS stays a rejection even when the caller passes ok=true",
    standardsFail,
  );
  const storedStandardsFail = await readTaskFile(dir, "tx1");
  record(
    storedStandardsFail.review?.ok === false &&
      storedStandardsFail.review?.standards?.ok === false &&
      storedStandardsFail.review?.spec?.ok === true,
    "the per-axis rejection is stored with both axes separated",
    JSON.stringify(storedStandardsFail.review),
  );
  const standardsFailGate = await head.call("canMerge", { taskId: "tx1" });
  record(
    standardsFailGate.includes("failed cold review on STANDARDS") &&
      standardsFailGate.includes("STANDARDS: FAIL, SPEC: PASS"),
    "canMerge refuses and names STANDARDS when only spec passed",
    standardsFailGate,
  );

  // Spec fails while Standards passes: the standards pass must not approve either.
  const specFail = await reviewer.call("recordReview", {
    taskId: "tx1",
    commit: "abcdef1",
    ok: true,
    reviewerSessionId: "reviewer-two-axis",
    standards: { ok: true, findings: "clean: app.ts:10 matches the named shape" },
    spec: { ok: false, findings: "requirement 2 missing: no edge-case test" },
  });
  record(
    specFail.includes("ok=false") && specFail.includes("Approval withheld: standards=PASS spec=FAIL"),
    "spec FAIL with standards PASS stays a rejection even when the caller passes ok=true",
    specFail,
  );
  const specFailGate = await head.call("canMerge", { taskId: "tx1" });
  record(
    specFailGate.includes("failed cold review on SPEC") && specFailGate.includes("STANDARDS: PASS, SPEC: FAIL"),
    "canMerge refuses and names SPEC when only standards passed",
    specFailGate,
  );

  // Omitting ok is refused (fail-closed) rather than derived from the axes; nothing is recorded.
  const beforeOmitted = JSON.stringify((await readTaskFile(dir, "tx1")).review);
  const omitted = await reviewer.call("recordReview", {
    taskId: "tx1",
    commit: "abcdef1",
    reviewerSessionId: "reviewer-two-axis",
    standards: { ok: true, findings: "clean: app.ts:10 matches the named shape" },
    spec: { ok: true, findings: "requirement 1 covered" },
  });
  record(
    omitted.startsWith("Refused:") && omitted.includes("explicit boolean ok"),
    "omitting ok is refused even when both axes pass",
    omitted,
  );
  const nonBoolean = await reviewer.call("recordReview", {
    taskId: "tx1",
    commit: "abcdef1",
    ok: "true",
    reviewerSessionId: "reviewer-two-axis",
    standards: { ok: true, findings: "clean: app.ts:10 matches the named shape" },
    spec: { ok: true, findings: "requirement 1 covered" },
  });
  record(
    nonBoolean.startsWith("Refused:") && nonBoolean.includes("explicit boolean ok"),
    "a non-boolean ok is refused",
    nonBoolean,
  );
  record(
    JSON.stringify((await readTaskFile(dir, "tx1")).review) === beforeOmitted,
    "refused omitted and non-boolean ok reviews record nothing",
    JSON.stringify((await readTaskFile(dir, "tx1")).review),
  );

  // An explicit ok:true with both passing axes still records approval, and /factory tasks shows each axis.
  const explicitPass = await reviewer.call("recordReview", {
    taskId: "tx1",
    commit: "abcdef1",
    ok: true,
    reviewerSessionId: "reviewer-two-axis",
    standards: { ok: true, findings: "clean: app.ts:10 matches the named shape" },
    spec: { ok: true, findings: "requirement 1 covered" },
  });
  record(explicitPass.includes("ok=true"), "an explicit ok=true with both passing axes approves", explicitPass);
  await head.run("factory", "tasks");
  record(
    head.notices.some((n) => n.includes("review ok@abcdef1 (standards=PASS, spec=PASS, reviewer-two-axis)")),
    "/factory tasks shows both axis verdicts",
    JSON.stringify(head.notices),
  );

  // Direct ledger forgery with a single combined ok is refused by the gate itself.
  await durableOf(mod).updateTask(dir, "tx1", (t) => {
    t.review = { commit: "abcdef1", ok: true, reviewerSessionId: "forged-reviewer", at: new Date().toISOString() };
  });
  const forgedGate = await head.call("canMerge", { taskId: "tx1" });
  record(
    forgedGate.includes("lacks separate Standards and Spec axis verdicts"),
    "a forged combined-only ledger review never approves",
    forgedGate,
  );
  await head.run("factory", "tasks");
  record(
    head.notices.some((n) => n.includes("review ok@abcdef1 (forged-reviewer)")),
    "/factory tasks falls back cleanly for a legacy review without axes",
    JSON.stringify(head.notices),
  );
});

test("a malformed ledger axis is dropped on read and never approves", async () => {
  const dir = workspace();
  const head = harness(dir, { sessionId: "head-malformed", hasUI: true });
  await head.call("planVerdict", { taskId: "mal1", size: "small", why: "malformed axis normalization" });
  await head.call("setStatus", { taskId: "mal1", status: "reviewing", commit: "abcdef1" });
  await durableOf(mod).updateTask(dir, "mal1", (t) => {
    t.review = {
      commit: "abcdef1",
      ok: true,
      reviewerSessionId: "reviewer-mal1",
      at: new Date().toISOString(),
      standards: { ok: "yes", findings: 123 },
      spec: { ok: true, findings: "requirement 1 covered by app.test.ts:3" },
    };
  });
  const stored = await readTaskFile(dir, "mal1");
  record(
    stored.review?.standards === undefined,
    "normalizeReview drops a malformed standards axis on read",
    JSON.stringify(stored.review),
  );
  record(
    stored.review?.spec?.ok === true && stored.review?.spec?.findings === "requirement 1 covered by app.test.ts:3",
    "normalizeReview preserves the valid spec axis",
    JSON.stringify(stored.review?.spec),
  );
  const gate = await head.call("canMerge", { taskId: "mal1" });
  record(
    gate.includes("lacks separate Standards and Spec axis verdicts"),
    "canMerge refuses a review whose malformed axis was dropped",
    gate,
  );
});

test("a long standards body never truncates away the SPEC heading", async () => {
  const dir = workspace();
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "long1", size: "small", why: "summary truncation" });
  await call("setStatus", { taskId: "long1", status: "reviewing", commit: "abcdef1" });
  const longStandards = `clean with evidence: ${"app.ts:1 matches the named shape. ".repeat(60)}`;
  const longExtra = `summary: ${"detail ".repeat(120)}`;
  const recorded = await call("recordReview", {
    taskId: "long1",
    commit: "abcdef1",
    ok: true,
    reviewerSessionId: "reviewer-long1",
    standards: { ok: true, findings: longStandards },
    spec: { ok: true, findings: "requirement 1 covered by app.test.ts:3" },
    summary: longExtra,
  });
  record(recorded.includes("### SPEC (PASS)"), "the review response keeps the SPEC heading", recorded.slice(-200));
  const stored = await readTaskFile(dir, "long1");
  const summary = stored.review?.summary ?? "";
  record(
    longStandards.length > 1500 &&
      summary.includes("### STANDARDS (PASS)") &&
      summary.includes("### SPEC (PASS)") &&
      summary.length <= 2000,
    "a long standards body never truncates away the SPEC heading",
    `standards=${longStandards.length} summary=${summary.length} hasSpec=${summary.includes("### SPEC (PASS)")}`,
  );
});

test("cold review refuses a reviewer session matching the commit's Factory-Author-Session trailer", async () => {
  const dir = gitLaneRepo();
  const { call } = harness(dir, { bashResult: realBash(dir), sessionId: "session-head" });
  await call("ensureWorktree", { taskId: "tr1" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "tr1");
  fs.writeFileSync(path.join(lane, "work.txt"), "hello\n");
  runGit(lane, ["add", "-A"]);
  runGit(lane, ["commit", "-q", "-m", "feat: trailer test\n\nFactory-Author-Session: worker-sess-42"]);
  const sha = runGit(lane, ["rev-parse", "HEAD"]).trim();

  await call("planVerdict", { taskId: "tr1", size: "small", why: "trailer check" });
  await call("setStatus", { taskId: "tr1", status: "reviewing", commit: sha });
  const saved = await readTaskFile(dir, "tr1");
  record(saved.authorSessionId === "worker-sess-42", "setStatus captures Factory-Author-Session from the commit trailer", String(saved.authorSessionId));

  const workerHarness = harness(dir, { bashResult: realBash(dir), sessionId: "worker-sess-42" });
  const refused = await workerHarness.call("recordReview", { taskId: "tr1", commit: sha, ok: true });
  record(
    refused.startsWith("Refused:") && refused.includes("worker-sess-42"),
    "worker session cannot approve its own commit identified by trailer",
    refused,
  );

  await durableOf(mod).updateTask(dir, "tr1", (t) => {
    t.authorSessionId = null;
    t.review = {
      commit: sha,
      ok: true,
      reviewerSessionId: "worker-sess-42",
      at: new Date().toISOString(),
      ...axes(),
    };
  });
  const trailerGate = await call("canMerge", { taskId: "tr1" });
  record(
    trailerGate.includes("came from the author session (worker-sess-42)"),
    "canMerge checks Factory-Author-Session trailer even when ledger authorSessionId is absent",
    trailerGate,
  );

  const coldReviewer = harness(dir, { bashResult: realBash(dir), sessionId: "cold-reviewer-99" });
  const ok = await coldReviewer.call("recordReview", { taskId: "tr1", commit: sha, ok: true, ...axes() });
  record(ok.includes("ok=true") && ok.includes("cold-reviewer-99"), "distinct cold reviewer passes trailer check", ok);
  const passGate = await call("canMerge", { taskId: "tr1" });
  record(passGate.includes(`meets the merge gate at ${sha}`), "canMerge passes with cold reviewer distinct from commit trailer author", passGate);
});

test("delegate reviewer returns VERDICT without factory tools and head records it using dispatch runId", async () => {
  const dir = gitLaneRepo();
  fakeVerify(dir);
  withCheck(dir, "test -f README.md");
  const head = harness(dir, { bashResult: realBash(dir), sessionId: "session-head-d1" });

  await head.call("planVerdict", { taskId: "d1proof", size: "small", why: "delegate cold review proof" });
  await head.call("ensureWorktree", { taskId: "d1proof" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "d1proof");
  fs.writeFileSync(path.join(lane, "feature.txt"), "ok\n");
  runGit(lane, ["add", "-A"]);
  runGit(lane, ["commit", "-q", "-m", "feat: d1 proof\n\nFactory-Author-Session: worker-run-abc"]);
  const sha = runGit(lane, ["rev-parse", "HEAD"]).trim();

  await head.call("setStatus", { taskId: "d1proof", status: "reviewing", commit: sha });
  await head.call("runCheck", { taskId: "d1proof" });

  // Faithful delegate simulation: delegate only exposes built-in tools (no recordReview / runCheck / contact_supervisor needed).
  const reviewerBrief = fs.readFileSync(path.join(PACKAGE_ROOT, "agents", "reviewer.md"), "utf-8");
  const delegateTools = ["read", "grep", "find", "ls", "bash", "edit", "write", "contact_supervisor"];
  record(
    !delegateTools.includes("recordReview") &&
      reviewerBrief.includes("VERDICT:") &&
      reviewerBrief.includes("### STANDARDS") &&
      reviewerBrief.includes("### SPEC") &&
      reviewerBrief.includes("file:line") &&
      !reviewerBrief.includes("with `recordReview("),
    "reviewer brief instructs delegate to return a two-axis VERDICT without factory tools",
    reviewerBrief.slice(0, 200),
  );

  // The reviewer's one fresh-context message carries both axes as separate sections and a
  // per-axis VERDICT block. The head parses each axis and records both, never a single boolean.
  const reviewMessage = ({ standards = "PASS", spec = "PASS", verify = "PASS" } = {}) =>
    [
      "### VERIFY",
      `${verify} — test -f README.md passed on clean tree`,
      "",
      "### STANDARDS",
      `${standards} — ${standards === "PASS" ? "clean: app.tsx:1 matches the existing shape" : "app.tsx:1 re-invents the named shape"}`,
      "",
      "### SPEC",
      `${spec} — ${spec === "PASS" ? "clean: requirement 1 covered" : "requirement 2 missing: no edge-case test"}`,
      "",
      `VERDICT: ${verify === "PASS" && standards === "PASS" && spec === "PASS" ? "PASS" : "FAIL"}`,
      `COMMIT: ${sha}`,
      `VERIFY: ${verify}`,
      `STANDARDS: ${standards}`,
      `SPEC: ${spec}`,
      "REASONS: simulated cold reviewer",
      "SELF-REPORTED-ID: forged-untrusted-text",
    ].join("\n");
  const parseVerdict = (text) => ({
    verdict: /^VERDICT:\s*(PASS|FAIL)\b/m.exec(text)?.[1],
    commit: /^COMMIT:\s*([0-9a-f]{7,40})\b/m.exec(text)?.[1],
    verify: /^VERIFY:\s*(PASS|FAIL)\b/m.exec(text)?.[1],
    standards: /^STANDARDS:\s*(PASS|FAIL)\b/m.exec(text)?.[1],
    spec: /^SPEC:\s*(PASS|FAIL)\b/m.exec(text)?.[1],
  });
  const axesFromVerdict = (parsed) => ({
    standards: {
      ok: parsed.standards === "PASS",
      findings: parsed.standards === "PASS" ? "app.tsx:1 clean" : "app.tsx:1 re-invents the named shape",
    },
    spec: {
      ok: parsed.spec === "PASS",
      findings: parsed.spec === "PASS" ? "requirement 1 covered" : "requirement 2 missing",
    },
  });

  // Simulated pi-subagents single foreground dispatch result: child returns VERDICT text only;
  // trusted identity comes from dispatch result details.runId, not self-reported text.
  const dispatchResult = {
    content: [{ type: "text", text: reviewMessage() }],
    details: {
      mode: "single",
      runId: "subagent-run-cold-9f2a",
      results: [{ agent: "delegate", exitCode: 0, sessionFile: "/tmp/sessions/cold-9f2a.jsonl" }],
    },
  };
  const parsed = parseVerdict(dispatchResult.content[0].text);
  const dispatchChildId = dispatchResult.details.runId;
  record(
    parsed.verdict === "PASS" &&
      parsed.commit === sha &&
      parsed.verify === "PASS" &&
      parsed.standards === "PASS" &&
      parsed.spec === "PASS" &&
      dispatchChildId === "subagent-run-cold-9f2a",
    "head extracts both axis verdicts, the commit SHA, and trusted child id from dispatch result",
    JSON.stringify({ parsed, dispatchChildId }),
  );

  // Self-approval from head (omitting reviewerSessionId) or passing worker's trailer id still refuses.
  const refusedWorker = await head.call("recordReview", {
    taskId: "d1proof",
    commit: sha,
    ok: true,
    reviewerSessionId: "worker-run-abc",
  });
  record(
    refusedWorker.startsWith("Refused:") && refusedWorker.includes("matches the author session"),
    "head recording reviewerSessionId matching author trailer is refused",
    refusedWorker,
  );

  // Both axes pass: approval carries both sections into the ledger.
  const recorded = await head.call("recordReview", {
    taskId: "d1proof",
    commit: parsed.commit,
    ok: parsed.verdict === "PASS" && parsed.standards === "PASS" && parsed.spec === "PASS",
    reviewerSessionId: dispatchChildId,
    ...axesFromVerdict(parsed),
    summary: "Verify PASS, Standards PASS, Spec PASS",
  });
  record(
    recorded.includes(`at ${sha}: ok=true (reviewer session ${dispatchChildId})`) &&
      recorded.includes("### STANDARDS (PASS)") &&
      recorded.includes("### SPEC (PASS)"),
    "head records both passing axes with the trusted dispatch runId",
    recorded,
  );

  const gate = await head.call("canMerge", { taskId: "d1proof" });
  record(
    gate.includes(`Task "d1proof" meets the merge gate at ${sha}`) && gate.includes(dispatchChildId),
    "canMerge passes after head records both delegate axes with dispatch runId",
    gate,
  );

  // Standards fail while Spec passes: the pass on Spec must not approve.
  const standardsFail = parseVerdict(reviewMessage({ standards: "FAIL" }));
  const standardsFailRecorded = await head.call("recordReview", {
    taskId: "d1proof",
    commit: standardsFail.commit,
    ok: standardsFail.verdict === "PASS" && standardsFail.standards === "PASS" && standardsFail.spec === "PASS",
    reviewerSessionId: "subagent-run-cold-standards",
    ...axesFromVerdict(standardsFail),
  });
  record(
    standardsFailRecorded.includes("ok=false") &&
      standardsFailRecorded.includes("### STANDARDS (FAIL)") &&
      standardsFailRecorded.includes("### SPEC (PASS)"),
    "standards FAIL while spec PASS records a rejection with both axes separated",
    standardsFailRecorded,
  );
  const standardsFailGate = await head.call("canMerge", { taskId: "d1proof" });
  record(
    standardsFailGate.includes("failed cold review on STANDARDS") &&
      standardsFailGate.includes("STANDARDS: FAIL, SPEC: PASS"),
    "canMerge refuses and names STANDARDS when only the spec axis passed",
    standardsFailGate,
  );

  // Spec fail while Standards passes: the pass on Standards must not approve.
  const specFail = parseVerdict(reviewMessage({ spec: "FAIL" }));
  const specFailRecorded = await head.call("recordReview", {
    taskId: "d1proof",
    commit: specFail.commit,
    ok: specFail.verdict === "PASS" && specFail.standards === "PASS" && specFail.spec === "PASS",
    reviewerSessionId: "subagent-run-cold-spec",
    ...axesFromVerdict(specFail),
  });
  record(
    specFailRecorded.includes("ok=false") &&
      specFailRecorded.includes("### STANDARDS (PASS)") &&
      specFailRecorded.includes("### SPEC (FAIL)"),
    "spec FAIL while standards PASS records a rejection with both axes separated",
    specFailRecorded,
  );
  const specFailGate = await head.call("canMerge", { taskId: "d1proof" });
  record(
    specFailGate.includes("failed cold review on SPEC") &&
      specFailGate.includes("STANDARDS: PASS, SPEC: FAIL"),
    "canMerge refuses and names SPEC when only the standards axis passed",
    specFailGate,
  );

  // Verify fail while both axes pass: the overall VERDICT is FAIL, so the head records ok:false.
  const verifyFail = parseVerdict(reviewMessage({ verify: "FAIL" }));
  record(
    verifyFail.verdict === "FAIL" &&
      verifyFail.verify === "FAIL" &&
      verifyFail.standards === "PASS" &&
      verifyFail.spec === "PASS",
    "simulated reviewer returns VERDICT FAIL for VERIFY FAIL with both axes passing",
    JSON.stringify(verifyFail),
  );
  const verifyFailRecorded = await head.call("recordReview", {
    taskId: "d1proof",
    commit: verifyFail.commit,
    ok: verifyFail.verdict === "PASS" && verifyFail.standards === "PASS" && verifyFail.spec === "PASS",
    reviewerSessionId: "subagent-run-cold-verify",
    ...axesFromVerdict(verifyFail),
  });
  record(
    verifyFailRecorded.includes("ok=false") &&
      verifyFailRecorded.includes("### STANDARDS (PASS)") &&
      verifyFailRecorded.includes("### SPEC (PASS)"),
    "VERIFY FAIL with both axes passing records a rejection",
    verifyFailRecorded,
  );
  const storedVerifyFail = await readTaskFile(dir, "d1proof");
  record(
    storedVerifyFail.review?.ok === false &&
      storedVerifyFail.review?.standards?.ok === true &&
      storedVerifyFail.review?.spec?.ok === true,
    "the verify veto is stored as ok:false while both axes stay PASS",
    JSON.stringify(storedVerifyFail.review),
  );
  const verifyFailGate = await head.call("canMerge", { taskId: "d1proof" });
  record(
    verifyFailGate.includes("has a failing cold review verdict (ok=false)") &&
      !verifyFailGate.includes("meets the merge gate"),
    "canMerge refuses when VERIFY failed even though both axes passed",
    verifyFailGate,
  );
});

test("a size verdict cannot shrink once build work starts", async () => {
  const dir = workspace();
  const { call } = harness(dir);
  const plan = path.join(dir, ".pi", "factory", "plan");
  fs.mkdirSync(plan, { recursive: true });
  fs.writeFileSync(path.join(plan, "shrink1.md"), "# plan\n");

  await call("planVerdict", { taskId: "shrink1", size: "architecture", why: "rewrite" });
  await call("setStatus", { taskId: "shrink1", status: "reviewing", commit: "abcdef1" });
  const down = await call("planVerdict", { taskId: "shrink1", size: "small", why: "never mind" });
  record(
    down ===
      'Refused: "shrink1" already started work under a "architecture" verdict. A verdict cannot shrink after build work starts.',
    "verdict refuses to shrink after work starts",
    down,
  );
  const up = await call("planVerdict", { taskId: "shrink1", size: "architecture", why: "restated" });
  record(
    typeof up === "string" && up.startsWith('Recorded size verdict "architecture" for "shrink1"'),
    "restating the same verdict still works",
    up,
  );
});

test("a size verdict can grow after build work starts", async () => {
  const dir = workspace();
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "grow1", size: "small", why: "looked small" });
  await call("setStatus", { taskId: "grow1", status: "reviewing", commit: "abcdef1" });
  const grown = await call("planVerdict", { taskId: "grow1", size: "architecture", why: "it is a migration" });
  record(
    grown.startsWith('Recorded size verdict "architecture" for "grow1"'),
    "a verdict can grow to architecture once work starts",
    grown,
  );
  const after = await readTaskFile(dir, "grow1");
  record(after.size === "architecture", "the grown verdict is what the gate reads", after.size);
  const down = await call("planVerdict", { taskId: "grow1", size: "small", why: "never mind" });
  record(
    down ===
      'Refused: "grow1" already started work under a "architecture" verdict. A verdict cannot shrink after build work starts.',
    "the grown verdict still cannot shrink",
    down,
  );
});

test("merge needs a size verdict and a cold review", async () => {
  const dir = workspace();
  const { call } = harness(dir, { sessionId: "head-1", bashResult: laneStub(new Set()) });

  await call("ensureWorktree", { taskId: "nb2" });
  await call("setStatus", { taskId: "nb2", status: "reviewing", commit: "abcdef1" });
  const unsized = await call("canMerge", { taskId: "nb2" });
  record(
    unsized === 'Task "nb2" has no size verdict. Next: planVerdict("nb2","small"|"architecture",why).',
    "merge refused without a size verdict",
    unsized,
  );

  await call("planVerdict", { taskId: "nb1", size: "small", why: "typo" });
  await call("setStatus", { taskId: "nb1", status: "reviewing", commit: "abcdef1" });
  const noReview = await call("mergeTask", { taskId: "nb1" });
  record(noReview.includes("lacks a cold review verdict at abcdef1"), "merge refused without a cold review", noReview);
});

test("architecture merges need a per-task plan and a cold review", async () => {
  const dir = workspace();
  const { call } = harness(dir, { sessionId: "author-arch" });
  const plan = path.join(dir, ".pi", "factory", "plan");
  fs.mkdirSync(plan, { recursive: true });
  fs.writeFileSync(path.join(plan, "other-task.md"), "# someone else's plan\n");

  await call("planVerdict", { taskId: "arch1", size: "architecture", why: "rewrite" });
  await call("setStatus", { taskId: "arch1", status: "reviewing", commit: "abcdef1" });
  await call("recordReview", { taskId: "arch1", commit: "abcdef1", ok: true, reviewerSessionId: "reviewer-arch", ...axes() });

  const noPlan = await call("mergeTask", { taskId: "arch1" });
  record(
    noPlan.includes('Task "arch1" is architecture-sized and has no plan at .pi/factory/plan/arch1.md'),
    "architecture merge refused without this task's own plan",
    noPlan,
  );

  fs.writeFileSync(path.join(plan, "arch1.md"), "# plan\n");
  const merged = await call("mergeTask", { taskId: "arch1" });
  record(
    merged.includes('Task "arch1" meets the merge gate at abcdef1'),
    "architecture merge passes once the task's own plan and cold review exist",
    merged,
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
  record(gate.includes('Task "per1" lacks a cold review verdict at abcdef1'), "a fresh module load reads the task back", gate);
  const bad = await second.call("canMerge", { taskId: "legacy" });
  record(bad === 'Unknown task "legacy". Next: ensureWorktree("legacy"), then planVerdict("legacy","small"|"architecture",why).', "an old task JSON file is invisible, not imported", bad);
  record(fs.readFileSync(legacyPath, "utf8") === legacyBytes, "the old task JSON file is never rewritten", "legacy file changed");
  const reopened = await readTaskFile(dir, "per1", secondModule);
  record(reopened.status === "reviewing" && reopened.commit === "abcdef1", "the reopened ledger still has the task", JSON.stringify(reopened));
});

test("no mutating tool writes a JSON task tree", async () => {
  const dir = workspace();
  fakeVerify(dir);
  withCheck(dir);
  const { call } = harness(dir, { sessionId: "author-json0", bashResult: laneStub(new Set(), { check: checkStub({ commit: "abcdef1" }) }) });

  await call("ensureWorktree", { taskId: "json0" });
  await call("planVerdict", { taskId: "json0", size: "small", why: "durable only" });
  await call("setStatus", { taskId: "json0", status: "reviewing", commit: "abcdef1" });
  await call("runCheck", { taskId: "json0" });
  await call("recordReview", { taskId: "json0", commit: "abcdef1", ok: true, reviewerSessionId: "reviewer-json0", ...axes() });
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
  const { call } = harness(dir, { sessionId: "author-anch", bashResult: checkStub({ commit: "abcdef1" }) });
  await call("planVerdict", { taskId: "anch1", size: "small", why: "anchor probe" });
  const live = await waitForAnchor(dir, "anch1", "sleeping");
  record(live.status === "sleeping", "a live factory task has a live durable anchor", JSON.stringify(live.status));
  record(typeof live.id === "number", "the ledger records the anchor task id", JSON.stringify(live.id));

  await call("setStatus", { taskId: "anch1", status: "reviewing", commit: "abcdef1" });
  await call("runCheck", { taskId: "anch1" });
  await call("recordReview", { taskId: "anch1", commit: "abcdef1", ok: true, reviewerSessionId: "reviewer-anch", ...axes() });
  await call("mergeTask", { taskId: "anch1" });
  const settled = await waitForAnchor(dir, "anch1", "terminal");
  record(settled.status === "terminal", "merging the factory task settles its anchor", JSON.stringify(settled.state));
  record(
    settled.state?.outcome?.status === "completed" && settled.state?.outcome?.result?.status === "merged",
    "the settled anchor records the status it settled at",
    JSON.stringify(settled.state?.outcome),
  );

  // Abandonment settles too, and a task moved back out of a terminal status gets a new anchor.
  await call("planVerdict", { taskId: "anch2", size: "small", why: "anchor probe" });
  await call("setStatus", { taskId: "anch2", status: "abandoned" });
  const abandoned = await waitForAnchor(dir, "anch2", "terminal");
  record(
    abandoned.state?.outcome?.result?.status === "abandoned",
    "abandoning the factory task settles its anchor",
    JSON.stringify(abandoned.state?.outcome),
  );
  await call("setStatus", { taskId: "anch2", status: "running" });
  const revived = await waitForAnchor(dir, "anch2", "sleeping");
  record(revived.id !== abandoned.id, "a resurrected task gets a fresh anchor", `${abandoned.id} -> ${revived.id}`);
});

test("the store reopens in a second process with the same task, cold review and check", async () => {
  const dir = workspace();
  fakeVerify(dir);
  withCheck(dir);
  const { call } = harness(dir, { sessionId: "author-s2p", bashResult: checkStub({ commit: "abcdef1" }) });
  await call("planVerdict", { taskId: "s2p", size: "small", why: "second process" });
  await call("setStatus", { taskId: "s2p", status: "reviewing", commit: "abcdef1" });
  await call("runCheck", { taskId: "s2p" });
  await call("recordReview", { taskId: "s2p", commit: "abcdef1", ok: true, reviewerSessionId: "reviewer-s2p", ...axes() });
  await waitForAnchor(dir, "s2p", "sleeping");

  const res = spawnSync(process.execPath, [PROBE, "read", dir, "s2p"], { encoding: "utf8", env: cleanEnv() });
  record(res.status === 0, "the second process reads the store and exits cleanly", res.stderr || `status ${res.status}`);
  const out = parseJson(String(res.stdout).trim().split("\n").at(-1) || "{}", "second-process stdout");
  record(
    out.task?.status === "reviewing" && out.task?.commit === "abcdef1" && out.task?.size === "small",
    "the second process sees the same task, status, size, and commit",
    JSON.stringify(out.task && { status: out.task.status, commit: out.task.commit, size: out.task.size }),
  );
  record(
    out.task?.review?.commit === "abcdef1" &&
      out.task?.review?.ok === true &&
      out.task?.review?.reviewerSessionId === "reviewer-s2p" &&
      out.task?.authorSessionId === "author-s2p",
    "the second process sees the cold review verdict and distinct author/reviewer sessions",
    JSON.stringify({ review: out.task?.review, author: out.task?.authorSessionId }),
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
    out.task?.review?.ok === true &&
      out.task?.review?.reviewerSessionId === "probe-reviewer-session" &&
      out.task?.check?.ok === true,
    "the cold review and the check survived the crash",
    JSON.stringify({ review: out.task?.review, check: out.task?.check?.ok }),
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

    const { call } = harness(dir, { sessionId: "author-np1" });
    const verdict = await call("planVerdict", { taskId: "np1", size: "small", why: "providerless gate probe" });
    record(
      verdict === 'Recorded size verdict "small" for "np1" at event-1: providerless gate probe',
      "planVerdict records the size through the providerless store",
      verdict,
    );
    await call("setStatus", { taskId: "np1", status: "reviewing", commit: "abcdef1" });
    const gate = await call("canMerge", { taskId: "np1" });
    record(
      gate.includes('Task "np1" lacks a cold review verdict at abcdef1') && gate.includes("recordReview"),
      "canMerge refuses for the documented missing cold review with zero providers",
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

test("merge gate needs passing check and cold review on the exact commit", async () => {
  const dir = workspace();
  withCheck(dir);
  const { call } = harness(dir, { sessionId: "author-m1", bashResult: checkStub({ commit: "abcdef1" }) });
  await call("planVerdict", { taskId: "m1", size: "small", why: "two file change" });
  await call("setStatus", { taskId: "m1", status: "reviewing", commit: "abcdef1" });

  const noCheck = await call("mergeTask", { taskId: "m1" });
  record(noCheck.includes("has no passing check at abcdef1"), "merge blocked without a passing check", noCheck);

  await call("runCheck", { taskId: "m1" });
  const noReview = await call("mergeTask", { taskId: "m1" });
  record(noReview.includes("lacks a cold review verdict at abcdef1"), "merge blocked without a cold review", noReview);

  const stale = await call("recordReview", { taskId: "m1", commit: "1234567", ok: true, reviewerSessionId: "reviewer-m1", ...axes() });
  record(stale.includes("has no passing check at 1234567"), "recordReview refuses ok=true on an unchecked commit", stale);

  const review = await call("recordReview", { taskId: "m1", commit: "abcdef1", ok: true, reviewerSessionId: "reviewer-m1", ...axes() });
  record(review.includes("Recorded cold review"), "cold review recorded on exact commit", review);

  // New commit invalidates both check and review.
  await call("setStatus", { taskId: "m1", status: "reviewing", commit: "1234567" });
  const staleGate = await call("mergeTask", { taskId: "m1" });
  record(staleGate.includes("has no passing check at 1234567"), "new commit invalidates check and review", staleGate);

  await call("setStatus", { taskId: "m1", status: "reviewing", commit: "abcdef1" });
  const merged = await call("mergeTask", { taskId: "m1" });
  record(merged.includes("meets the merge gate at abcdef1"), "merge passes on the exact commit", merged);

  const after = await call("canMerge", { taskId: "m1" });
  record(after.includes("already merged"), "task is merged afterwards", after);
});

test("a merge is refused when the commit never reached the base branch", async () => {
  const dir = workspace();
  const { call } = harness(dir, {
    sessionId: "author-base1",
    bashResult: (command) =>
      command.includes("merge-base --is-ancestor") ? "MISSING:master" : defaultBashResult(command),
  });
  await call("planVerdict", { taskId: "base1", size: "small", why: "one file" });
  await call("setStatus", { taskId: "base1", status: "reviewing", commit: "abcdef1" });
  await call("recordReview", { taskId: "base1", commit: "abcdef1", ok: true, reviewerSessionId: "reviewer-base1", ...axes() });

  const refused = await call("mergeTask", { taskId: "base1" });
  record(
    refused.startsWith("Refused: abcdef1 is not on master."),
    "merge refused while the commit is off the base branch",
    refused,
  );
  const stillOpen = await call("canMerge", { taskId: "base1" });
  record(
    stillOpen.startsWith('Task "base1" meets the merge gate at abcdef1'),
    "refused merge leaves the task unmerged",
    stillOpen,
  );
});

test("a task created before the check was configured is refused for the check", async () => {
  const dir = workspace();
  const { call } = harness(dir, { sessionId: "author-leg" });
  await call("planVerdict", { taskId: "legacy", size: "small", why: "predates the check" });
  withCheck(dir);

  const refused = await call("recordReview", {
    taskId: "legacy",
    commit: "abcdef1",
    ok: true,
    reviewerSessionId: "reviewer-leg",
    ...axes(),
  });
  record(
    refused.startsWith("Refused: ") && refused.includes("has no passing check at abcdef1"),
    "a task with no check yet is refused for the check, not crashed",
    refused,
  );
  record(
    (await readTaskFile(dir, "legacy")).review === null,
    "the refused cold review records nothing",
    JSON.stringify((await readTaskFile(dir, "legacy")).review),
  );
});

test("the merge gate itself re-reads the check, so an old review cannot bypass it", async () => {
  const dir = workspace();
  const { call } = harness(dir, { sessionId: "author-bk1", bashResult: checkStub() });
  await call("planVerdict", { taskId: "bk1", size: "small", why: "predates the check" });
  await call("setStatus", { taskId: "bk1", status: "reviewing", commit: "abcdef1" });

  const review = await call("recordReview", { taskId: "bk1", commit: "abcdef1", ok: true, reviewerSessionId: "reviewer-bk1", ...axes() });
  record(review.includes('Recorded cold review for "bk1"'), "a review without a configured check still lands", review);

  withCheck(dir);
  const listed = await call("canMerge", { taskId: "bk1" });
  record(
    listed.includes('Task "bk1" has no passing check at abcdef1') && listed.includes('runCheck("bk1")'),
    "a task whose review predates the check is refused by the gate itself",
    listed,
  );
});

test("the task listing names the missing check", async () => {
  const dir = workspace();
  withCheck(dir);
  const { call, run, notices } = harness(dir, { sessionId: "author-ls", bashResult: checkStub(), hasUI: true });
  await call("planVerdict", { taskId: "ls1", size: "small", why: "listing" });
  await call("setStatus", { taskId: "ls1", status: "reviewing", commit: "abcdef1" });

  await call("planVerdict", { taskId: "ls0", size: "small", why: "listing the closed one" });
  await call("setStatus", { taskId: "ls0", status: "reviewing", commit: "abcdef1" });
  await call("runCheck", { taskId: "ls0" });
  await call("recordReview", { taskId: "ls0", commit: "abcdef1", ok: true, reviewerSessionId: "reviewer-ls0", ...axes() });
  await call("mergeTask", { taskId: "ls0" });

  const before = JSON.stringify(await readLedgerFile(dir));
  await run("factory", "tasks");
  record(
    notices.some((n) => n.startsWith("ls0: merged, small, abcdef1,") && n.includes("closed, base master")),
    "a merged task advertises nothing missing",
    JSON.stringify(notices),
  );
  record(
    notices.some((n) => n.startsWith("ls1: reviewing, small, abcdef1,") && n.includes("missing: check, review")),
    "the listing agrees with the gate about a missing check and review",
    JSON.stringify(notices),
  );
  record(JSON.stringify(await readLedgerFile(dir)) === before, "listing tasks writes nothing", "ledger changed");
});

test("a host without the bash tool says the check did not run", async () => {
  const dir = workspace();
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
  await call("planVerdict", { taskId: "s1", size: "small", why: "seed" });
  const refused = await call("setStatus", { taskId: "s1", status: "merged" });
  record(refused.includes("merged comes from mergeTask"), "setStatus refuses merged", refused);
  const gate = await call("canMerge", { taskId: "s1" });
  record(!gate.includes("meets the merge gate"), "refused setStatus left the task unmerged", gate);
});

test("recordReview rejects a non-commit", async () => {
  const dir = workspace();
  const { call } = harness(dir, { sessionId: "reviewer-a1" });
  await call("planVerdict", { taskId: "a1", size: "small", why: "seed" });
  const refused = await call("recordReview", { taskId: "a1", commit: "not-a-sha", ok: true, reviewerSessionId: "reviewer-a1" });
  record(refused.toLowerCase().includes("commit"), "non-hex commit refused", refused);
});

test("human contact retries then escalates", async () => {
  const dir = workspace();
  const { call } = harness(dir);
  await call("planVerdict", { taskId: "h1", size: "small", why: "seed" });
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
  await call("planVerdict", { taskId: "p1", size: "small", why: "seed" });
  await call("setStatus", { taskId: "p1", status: "reviewing", commit: "aaaaaaa" });
  const paused = await call("setStatus", { taskId: "p1", status: "paused" });
  record(paused.includes("paused at event-3"), "pause reports the event bookmark", paused);

  const p1Events = (await readLedgerFile(dir)).events.filter((event) => event.taskId === "p1");
  const pausedEvent = p1Events.at(-1);
  record(
    pausedEvent?.kind === "paused" && pausedEvent?.commit === "aaaaaaa",
    "the ledger records the paused event with the commit",
    JSON.stringify(pausedEvent),
  );
  record(p1Events.length === 3, "the pause event count matches the reported bookmark", String(p1Events.length));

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
  const { run, emit, call } = harness(dir, { bashResult: laneStub(new Set()) });

  await run("factory");
  await emit("input", { source: "user", text: "migrate the app to react native" });
  const planDir = path.join(dir, ".pi", "factory", "plan");
  record(
    !fs.existsSync(planDir) || fs.readdirSync(planDir).length === 0,
    "migration text writes no plan marker file",
    String(fs.existsSync(planDir)),
  );

  await call("ensureWorktree", { taskId: "g1" });
  await call("setStatus", { taskId: "g1", status: "reviewing", commit: "abcdef1" });
  const refused = await call("canMerge", { taskId: "g1" });
  record(
    refused === 'Task "g1" has no size verdict. Next: planVerdict("g1","small"|"architecture",why).',
    "the size verdict, not a plan, is what blocks the gate first",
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

test("the head section carries the head brief, direct subagent dispatch, and task zero", async () => {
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
    section.includes('agent="delegate"') && section.includes("recordReview"),
    "the section documents direct native subagent dispatch and cold review",
    section.slice(0, 400),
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
    JSON.stringify(config.flow?.roles) === JSON.stringify(["builder", "reviewer", "planner", "docs-updater"]),
    "no-UI setup writes the full proposed flow",
    JSON.stringify(config.flow?.roles),
  );
  record(
    JSON.stringify(config.flow?.optional) === JSON.stringify(["planner", "docs-updater"]),
    "the flow records the optional roles it opted into",
    JSON.stringify(config.flow?.optional),
  );
  record(
    config.scopeDir === dir &&
      JSON.stringify(config.agents) === JSON.stringify(["head", "builder", "reviewer", "planner", "docs-updater"]),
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
    JSON.stringify(config.flow?.roles) === JSON.stringify(["builder", "reviewer"]),
    "choosing minimal writes builder and reviewer",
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
  await call("planVerdict", { taskId: "d1", size: "small", why: "seed" });
  const out = await call("doneForNow", { taskId: "d1", summary: "wrote the parser; next is the CLI flag" });
  record(
    out ===
      'Task "d1" parked at event-2. Summary: wrote the parser; next is the CLI flag Resume: setStatus running, then continue at the next step.',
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
    sessionId: "author-tasks",
    bashResult: laneStub(new Set(), { check: checkStub({ commit: "abcdef1234" }) }),
  });

  await call("ensureWorktree", { taskId: "empty1" });
  const emptyLane = path.join(dir, ".pi", "factory", "worktrees", "empty1");
  fs.mkdirSync(emptyLane, { recursive: true });
  await call("planVerdict", { taskId: "arch1", size: "architecture", why: "listing" });
  await call("setStatus", { taskId: "arch1", status: "reviewing", commit: "abcdef1234" });
  await call("recordReview", { taskId: "arch1", commit: "abcdef1234", ok: true, reviewerSessionId: "reviewer-arch1", ...axes() });
  await call("planVerdict", { taskId: "done1", size: "small", why: "listing" });
  await call("setStatus", { taskId: "done1", status: "reviewing", commit: "fedcba9876" });
  await call("recordReview", { taskId: "done1", commit: "fedcba9876", ok: true, reviewerSessionId: "reviewer-done1", ...axes() });

  const before = JSON.stringify(await readLedgerFile(dir));
  await run("factory", "tasks");

  record(
    notices.includes(
      `empty1: running, no verdict, no commit, missing: review, lane present at ${emptyLane}, base master`,
    ),
    "a new task lists missing cold review",
    JSON.stringify(notices),
  );
  record(
    notices.some((n) => n.startsWith("arch1: reviewing, architecture, abcdef1,") && n.includes("missing: plan")),
    "architecture-sized work without a plan owes the plan",
    JSON.stringify(notices),
  );
  record(
    notices.some((n) => n.startsWith("done1: reviewing, small, fedcba9,") && n.includes("missing: none")),
    "a task whose cold review covers the commit owes none",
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
    out.includes("No check configured") && out.includes("rests on the cold review verdict alone"),
    "runCheck says the gate rests on the cold review verdict when no check is configured",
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

test("cold review ok=true is refused until a configured check passes", async () => {
  const dir = workspace();
  withCheck(dir);
  const { call } = harness(dir, { sessionId: "author-gv1", bashResult: checkStub() });
  await call("planVerdict", { taskId: "gv1", size: "small", why: "probe" });
  const refused = await call("recordReview", { taskId: "gv1", commit: "abcdef1", ok: true, reviewerSessionId: "reviewer-gv1", ...axes() });
  record(
    refused.includes("no passing check at abcdef1") && refused.includes('runCheck("gv1")'),
    "cold review refused when a check is configured and nothing ran",
    refused,
  );
  const saved = await readTaskFile(dir, "gv1");
  record(saved.review === null, "a refused cold review records nothing", JSON.stringify(saved.review));
});

test("a check on another commit does not satisfy cold review for this one", async () => {
  const dir = workspace();
  withCheck(dir);
  const { call } = harness(dir, { sessionId: "author-gv2", bashResult: checkStub({ commit: "1234567" }) });
  await call("planVerdict", { taskId: "gv2", size: "small", why: "probe" });
  await call("runCheck", { taskId: "gv2" });
  const refused = await call("recordReview", { taskId: "gv2", commit: "abcdef1", ok: true, reviewerSessionId: "reviewer-gv2", ...axes() });
  record(refused.includes("no passing check at abcdef1"), "a passing run on another commit is not this commit", refused);
});

test("a passing check at the commit allows the cold review verdict", async () => {
  const dir = workspace();
  withCheck(dir);
  const { call } = harness(dir, { sessionId: "author-gv3", bashResult: checkStub({ commit: "abcdef1" }) });
  await call("planVerdict", { taskId: "gv3", size: "small", why: "probe" });
  await call("runCheck", { taskId: "gv3" });
  const ok = await call("recordReview", { taskId: "gv3", commit: "abcdef1", ok: true, reviewerSessionId: "reviewer-gv3", ...axes() });
  record(
    ok.startsWith('Recorded cold review for "gv3" at abcdef1: ok=true (reviewer session reviewer-gv3).') &&
      ok.includes("### STANDARDS (PASS)") &&
      ok.includes("### SPEC (PASS)"),
    "a passing check at the same commit allows the cold review",
    ok,
  );
});

test("no configured check lets the cold review verdict satisfy the gate", async () => {
  const dir = workspace();
  const { call } = harness(dir, { sessionId: "author-gv4" });
  await call("planVerdict", { taskId: "gv4", size: "small", why: "probe" });
  await call("setStatus", { taskId: "gv4", status: "reviewing", commit: "abcdef1" });
  const ok = await call("recordReview", { taskId: "gv4", commit: "abcdef1", ok: true, reviewerSessionId: "reviewer-gv4", ...axes() });
  record(
    ok.includes("Recorded cold review") && ok.includes("reviewer-gv4"),
    "an unchecked scope allows the cold review verdict",
    ok,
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
    notices.some((n) => n.includes(`t1: running, small, no commit, missing: review, lane present at ${lane}, base master`)),
    "a live lane is listed as present",
    JSON.stringify(notices),
  );
  record(
    notices.some((n) => n.includes("t2: running, small, no commit, missing: review, lane missing at")),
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

  // Build the gate the honest way: a commit in the lane, a clean check at it, and a cold review.
  fs.writeFileSync(path.join(lane, "feature.txt"), "feature\n");
  runGit(lane, ["add", "-A"]);
  runGit(lane, ["commit", "-q", "-m", "feat: lane work"]);
  const laneTip = runGit(lane, ["rev-parse", "HEAD"]).trim();
  await call("planVerdict", { taskId: "basegit", size: "small", why: "base probe" });
  await call("setStatus", { taskId: "basegit", status: "reviewing", commit: laneTip, authorSessionId: "author-basegit" });
  const check = await call("runCheck", { taskId: "basegit" });
  record(check.includes("passed") && check.includes(`in ${lane} on`), "runCheck measures the lane branch tip", check);
  record(check.includes("tree clean"), "the lane is clean at the checked commit", check);
  await call("recordReview", { taskId: "basegit", commit: laneTip, ok: true, reviewerSessionId: "reviewer-basegit", ...axes() });

  const gate = await call("canMerge", { taskId: "basegit" });
  record(
    gate.startsWith(`Task "basegit" meets the merge gate at ${laneTip} on base rebase/base`),
    "canMerge reports the recorded base",
    gate,
  );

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
    merged.startsWith(`Task "basegit" meets the merge gate at ${laneTip} on base rebase/base`),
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

  // 1. Merged task whose remote branch survived a no---delete-branch merge:
  // First prove the exact failure mode we avoid: trying to delete the local branch while the
  // lane worktree is checked out exits non-zero (just like `gh pr merge --delete-branch`).
  await call("ensureWorktree", { taskId: "remote-merged" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "remote-merged");
  fs.writeFileSync(path.join(lane, "greet.txt"), "hello\n");
  runGit(lane, ["add", "-A"]);
  runGit(lane, ["commit", "-q", "-m", "feat: greet"]);
  const tip = runGit(lane, ["rev-parse", "HEAD"]).trim();
  runGit(lane, ["push", "-q", "-u", "origin", "factory/remote-merged"]);

  await call("planVerdict", { taskId: "remote-merged", size: "small", why: "remote cleanup proof" });
  await call("setStatus", { taskId: "remote-merged", status: "reviewing", commit: tip, authorSessionId: "author-rm1" });
  await call("runCheck", { taskId: "remote-merged" });
  await call("recordReview", { taskId: "remote-merged", commit: tip, ok: true, reviewerSessionId: "reviewer-rm1", ...axes() });

  // Simulate `gh pr merge <N> --merge` WITHOUT `--delete-branch`, followed by `git pull` on base:
  // the lane worktree is still checked out, so merging on remote + pulling base succeeds cleanly,
  // whereas deleting the checked-out local branch beforehand fails with exit != 0.
  runGit(root, ["clone", "-q", bare, merger]);
  runGit(merger, ["config", "user.name", "Human Reviewer"]);
  runGit(merger, ["config", "user.email", "human@example.com"]);
  runGit(merger, ["merge", "--no-ff", "-q", "origin/factory/remote-merged", "-m", "Merge PR #1"]);
  runGit(merger, ["push", "-q", "origin", "main"]);
  const prematureDelete = spawnSync("git", ["-C", dir, "branch", "-D", "factory/remote-merged"], { encoding: "utf-8" });
  record(
    prematureDelete.status !== 0 && /used by worktree/i.test(prematureDelete.stderr || ""),
    "deleting lane branch while worktree is checked out fails (why --delete-branch must be omitted)",
    `exit=${prematureDelete.status} stderr=${(prematureDelete.stderr || "").trim()}`,
  );
  const pullAfterMerge = spawnSync("git", ["-C", dir, "pull", "--ff-only", "-q", "origin", "main"], { encoding: "utf-8" });
  record(
    pullAfterMerge.status === 0,
    "merge without --delete-branch chains cleanly into git pull on base",
    `exit=${pullAfterMerge.status} stderr=${(pullAfterMerge.stderr || "").trim()}`,
  );

  const merged = await call("mergeTask", { taskId: "remote-merged" });
  record(merged.includes('Task "remote-merged" meets the merge gate'), "mergeTask confirms merge on main after pull", merged);

  const cleaned = await call("cleanupTask", { taskId: "remote-merged" });
  record(
    cleaned.includes("Deleted branch factory/remote-merged") &&
      cleaned.includes("Deleted remote branch origin/factory/remote-merged.") &&
      cleaned.includes('Task "remote-merged" merged. Resources released.'),
    "cleanup removes worktree then deletes both local and remote lane branches",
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
  await call("setStatus", { taskId: "remote-gone", status: "reviewing", commit: tip2, authorSessionId: "author-rm2" });
  await call("runCheck", { taskId: "remote-gone" });
  await call("recordReview", { taskId: "remote-gone", commit: tip2, ok: true, reviewerSessionId: "reviewer-rm2", ...axes() });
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
  await call("ensureWorktree", { taskId: "rclean1" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "rclean1");
  await call("setStatus", { taskId: "rclean1", status: "reviewing", commit: "abcdef1" });
  const out = await call("cleanupTask", { taskId: "rclean1" });
  const after = await readTaskFile(dir, "rclean1");
  record(after.status === "reviewing", "cleanup leaves a reviewing task reviewing", after.status);
  record(!lanes.has(lane), "the lane is still removed", [...lanes].join(",") || "(no lanes)");
  record(out.includes("resources released; it is still reviewing."), "cleanup note names the surviving status", out);
});

test("short and full SHAs canonicalise to the same commit across setStatus, runCheck, recordReview, and canMerge", async () => {
  const dir = gitLaneRepo();
  withCheck(dir, "test -f README.md");
  const { call } = harness(dir, { bashResult: realBash(dir), sessionId: "author-sha1" });
  await call("ensureWorktree", { taskId: "sha1" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "sha1");
  fs.writeFileSync(path.join(lane, "work.txt"), "one\n");
  runGit(lane, ["add", "-A"]);
  runGit(lane, ["commit", "-q", "-m", "feat: lane commit one"]);
  const fullSha = runGit(lane, ["rev-parse", "HEAD"]).trim();
  const shortSha7 = fullSha.slice(0, 7);

  await call("planVerdict", { taskId: "sha1", size: "small", why: "sha canonicalisation" });
  const statusOut = await call("setStatus", { taskId: "sha1", status: "verifying", commit: shortSha7 });
  record(statusOut.includes("is now verifying"), "setStatus accepts short SHA in lane", statusOut);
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

  const revOut = await call("recordReview", { taskId: "sha1", commit: shortSha7, ok: true, reviewerSessionId: "reviewer-sha1", ...axes() });
  record(
    revOut.startsWith(`Recorded cold review for "sha1" at ${fullSha}: ok=true (reviewer session reviewer-sha1).`) &&
      revOut.includes("### STANDARDS (PASS)") &&
      revOut.includes("### SPEC (PASS)"),
    "recordReview accepts short SHA against runCheck's canonical SHA and prints canonical SHA",
    revOut,
  );

  const gate1 = await call("canMerge", { taskId: "sha1" });
  record(
    gate1.startsWith(`Task "sha1" meets the merge gate at ${fullSha} on base main`),
    "canMerge accepts when setStatus and recordReview mixed short/full SHAs",
    gate1,
  );

  // Direction 2 (reverse): setStatus with full SHA, recordReview with short SHA.
  await call("ensureWorktree", { taskId: "sha2" });
  const lane2 = path.join(dir, ".pi", "factory", "worktrees", "sha2");
  fs.writeFileSync(path.join(lane2, "work2.txt"), "two\n");
  runGit(lane2, ["add", "-A"]);
  runGit(lane2, ["commit", "-q", "-m", "feat: lane commit two"]);
  const fullSha2 = runGit(lane2, ["rev-parse", "HEAD"]).trim();
  const shortSha2 = fullSha2.slice(0, 7);

  await call("planVerdict", { taskId: "sha2", size: "small", why: "sha reverse canonicalisation" });
  await call("setStatus", { taskId: "sha2", status: "verifying", commit: fullSha2 });
  await call("runCheck", { taskId: "sha2" });
  const rev2 = await call("recordReview", { taskId: "sha2", commit: shortSha2, ok: true, reviewerSessionId: "reviewer-sha2", ...axes() });
  record(
    rev2.startsWith(`Recorded cold review for "sha2" at ${fullSha2}: ok=true (reviewer session reviewer-sha2).`) &&
      rev2.includes("### STANDARDS (PASS)") &&
      rev2.includes("### SPEC (PASS)"),
    "reverse direction: recordReview with short SHA canonicalises to full SHA",
    rev2,
  );
  const gate2 = await call("canMerge", { taskId: "sha2" });
  record(
    gate2.startsWith(`Task "sha2" meets the merge gate at ${fullSha2} on base main`),
    "reverse direction: canMerge accepts full setStatus + short recordReview",
    gate2,
  );

  // Bogus / unknown SHA refusal cases: setStatus and recordReview both refuse cleanly.
  const bogus = "deadbeef";
  const badStatus = await call("setStatus", { taskId: "sha2", status: "reviewing", commit: bogus });
  record(
    badStatus.startsWith("Refused:") && badStatus.includes(`commit "${bogus}"`),
    "setStatus refuses an unknown SHA cleanly",
    badStatus,
  );
  const afterBadStatus = await readTaskFile(dir, "sha2");
  record(afterBadStatus.commit === fullSha2, "refused bogus setStatus leaves canonical commit intact", afterBadStatus.commit);

  const badReview = await call("recordReview", { taskId: "sha2", commit: bogus, ok: true, reviewerSessionId: "reviewer-sha2" });
  record(
    badReview.startsWith("Refused:") && badReview.includes(`commit "${bogus}"`),
    "recordReview refuses an unknown SHA cleanly instead of storing a bogus string",
    badReview,
  );
  const nonHexReview = await call("recordReview", { taskId: "sha2", commit: "not-a-sha!", ok: true, reviewerSessionId: "reviewer-sha2" });
  record(
    nonHexReview.startsWith("Refused:"),
    "recordReview refuses a malformed SHA cleanly",
    nonHexReview,
  );
});

test("canMerge refusals name the repair call", async () => {
  const dir = workspace();
  const { call } = harness(dir, { sessionId: "author-rep1" });
  await call("planVerdict", { taskId: "rep1", size: "small", why: "repair probe" });
  await call("setStatus", { taskId: "rep1", status: "reviewing", commit: "abcdef1" });
  const gate = await call("canMerge", { taskId: "rep1" });
  record(gate.includes("lacks a cold review verdict at abcdef1"), "refusal names the missing cold review", gate);
  record(
    gate.includes('recordReview("rep1",abcdef1,<ok>,<reviewerSessionId>)') &&
      gate.includes("standards and spec axis verdicts") &&
      gate.includes("VERDICT is PASS"),
    "refusal names the repair call with the commit and both axes",
    gate,
  );
});

test("head section names the verification skill path and skill directory when present", async () => {
  const dir = workspace();
  fakeVerify(dir);
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "factory.json"), JSON.stringify({ scopeDir: dir, mode: "on" }));
  const { run, emit } = harness(dir);
  await run("factory");
  const on = { systemPromptOptions: { sections: {} } };
  await emit("before_agent_start", on);
  const section = String(on.systemPromptOptions.sections.factory ?? "");
  const skillDir = path.join(dir, ".pi", "skills", "verify-app");
  const skillPath = path.join(skillDir, "SKILL.md");
  record(section.includes(skillPath), "head section includes the verification skill path", section.slice(0, 400));
  record(section.includes(skillDir), "head section names the skill directory for skill-relative files", section.slice(0, 400));
});

test("head section resolves optional standard-commit skill honestly when present or absent", async () => {
  const dir = workspace();
  fakeVerify(dir);
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "factory.json"), JSON.stringify({ scopeDir: dir, mode: "on" }));
  const prevEnv = process.env.FACTORY_STANDARD_COMMIT_SKILL;
  const presentFile = path.join(dir, "custom-standard-commit.md");
  fs.writeFileSync(presentFile, "# custom standard-commit\n");
  const missingFile = path.join(dir, "does-not-exist", "SKILL.md");
  try {
    process.env.FACTORY_STANDARD_COMMIT_SKILL = presentFile;
    const { run, emit } = harness(dir);
    await run("factory");
    const withSkill = { systemPromptOptions: { sections: {} } };
    await emit("before_agent_start", withSkill);
    const presentSection = String(withSkill.systemPromptOptions.sections.factory ?? "");
    record(
      presentSection.includes(`(also documented in ${presentFile})`),
      "head section names the resolved standard-commit skill path when the file exists",
      presentSection.slice(0, 400),
    );

    process.env.FACTORY_STANDARD_COMMIT_SKILL = missingFile;
    const withoutSkill = { systemPromptOptions: { sections: {} } };
    await emit("before_agent_start", withoutSkill);
    const absentSection = String(withoutSkill.systemPromptOptions.sections.factory ?? "");
    record(
      !absentSection.includes(missingFile) &&
        absentSection.includes("optional standard-commit skill not installed") &&
        absentSection.includes("FACTORY_STANDARD_COMMIT_SKILL"),
      "head section degrades honestly when the standard-commit skill file is absent",
      absentSection.slice(0, 400),
    );
  } finally {
    if (prevEnv === undefined) delete process.env.FACTORY_STANDARD_COMMIT_SKILL;
    else process.env.FACTORY_STANDARD_COMMIT_SKILL = prevEnv;
  }
});

test("pi.skills lists only shipped skills and the cut catalog stays deleted", () => {
  const pkg = readJson(new URL("../package.json", import.meta.url));
  const skills = Array.isArray(pkg?.pi?.skills) ? pkg.pi.skills : [];
  record(
    JSON.stringify(skills) === JSON.stringify(["./skills/create-verification", "./skills/addressing-blockers"]),
    "pi.skills registers exactly the two shipped skills",
    JSON.stringify(skills),
  );
  record(skills.includes("./skills/create-verification"), "create-verification stays registered", JSON.stringify(skills));
  const missing = skills.filter((rel) => !fs.existsSync(path.join(PACKAGE_ROOT, String(rel), "SKILL.md")));
  record(missing.length === 0, "every pi.skills path exists on disk with a SKILL.md", missing.join(", ") || "(all present)");

  const deleted = ["reuse-first", "model-the-domain", "diagnose-fix", "prototype-variants", "garden", "build-the-lever", "retro", "maintain-factory"];
  const sources = [
    ["package.json", JSON.stringify(skills)],
    ["agents/builder.md", fs.readFileSync(new URL("../agents/builder.md", import.meta.url), "utf8")],
    ["agents/head.md", fs.readFileSync(new URL("../agents/head.md", import.meta.url), "utf8")],
    ["extensions/factory.ts", fs.readFileSync(new URL("../extensions/factory.ts", import.meta.url), "utf8")],
  ];
  const stale = [];
  for (const name of deleted) {
    for (const [file, text] of sources) {
      if (text.includes(name)) stale.push(`${file}: ${name}`);
    }
  }
  record(stale.length === 0, "no source names a deleted catalog skill", stale.join(", ") || "(none)");
  const present = deleted.filter((name) => fs.existsSync(path.join(PACKAGE_ROOT, "skills", name)));
  record(present.length === 0, "the deleted catalog skill directories are gone", present.join(", ") || "(all deleted)");
});

test("the commit protocol is not registered in pi.skills", () => {
  const pkg = readJson(new URL("../package.json", import.meta.url));
  const skills = Array.isArray(pkg?.pi?.skills) ? pkg.pi.skills : [];
  record(!skills.some((s) => String(s).includes("commit-protocol")), "pi.skills does not register the commit protocol", JSON.stringify(skills));
  record(skills.length >= 1, "pi.skills still registers the shared role skills", String(skills.length));
});

test("peerDependencies name only the three host-provided packages", () => {
  const pkg = readJson(new URL("../package.json", import.meta.url));
  const peers = Object.keys(pkg?.peerDependencies ?? {}).sort();
  record(
    JSON.stringify(peers) === JSON.stringify(["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "typebox"]),
    "peerDependencies list the three host-provided packages",
    JSON.stringify(peers),
  );
  record(!peers.includes("@earendil-works/pi-agent-core"), "pi-agent-core is not a peer dependency", JSON.stringify(peers));
  record(!peers.includes("@earendil-works/pi-tui"), "pi-tui is not a peer dependency", JSON.stringify(peers));
  record(
    pkg?.dependencies?.["@earendil-works/pi-durable"] === "1.6.0",
    "pi-durable stays the one declared runtime dependency",
    JSON.stringify(pkg?.dependencies),
  );
});

test("the sandbox durable set drops the dead pi-codemode and keeps partial-json reachable", async () => {
  record(DURABLE_PACKAGES.length === 5, "the sandbox links five durable packages", DURABLE_PACKAGES.join(","));
  for (const name of ["pi-durable", "pi-ai", "chord", "pi-schema", "pi-telemetry"])
    record(DURABLE_PACKAGES.includes(name), `the sandbox links ${name}`, DURABLE_PACKAGES.join(","));
  record(!DURABLE_PACKAGES.includes("pi-codemode"), "pi-codemode is not a sandbox durable package", DURABLE_PACKAGES.join(","));
  const { dir } = sandbox();
  dirs.push(dir);
  const codemode = path.join(dir, "node_modules", "@earendil-works", "pi-codemode");
  record(!fs.existsSync(codemode), "the sandbox has no @earendil-works/pi-codemode", codemode);
  // pi-ai's json-parse imports partial-json at module load; importing it through the sandbox
  // proves that dependency still resolves without pi-codemode linked.
  const probe = path.join(dir, "probe-json-parse.mjs");
  fs.writeFileSync(probe, 'export { parseStreamingJson } from "@earendil-works/pi-ai/utils/json-parse";\n');
  const { parseStreamingJson } = await import(pathToFileURL(probe).href);
  const partial = parseStreamingJson('{"a": 1, "b": "hel');
  record(
    JSON.stringify(partial) === '{"a":1,"b":"hel"}',
    "parseStreamingJson parses partial JSON through the sandbox pi-ai",
    JSON.stringify(partial),
  );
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

test("absent commitScopes keeps the default set, while invalid or unreadable config fails closed", async () => {
  const repo = tempGitRepo();
  fs.writeFileSync(path.join(repo, "MSG"), "feat(factory): default scope\n");
  const absent = runGuard(["--message-file", path.join(repo, "MSG")], repo);
  record(absent.status === 0, "absent commitScopes keeps the default factory scope valid", absent.stdout);
  fs.writeFileSync(path.join(repo, "MSG"), "feat(ui): outside default\n");
  const absentClosed = runGuard(["--message-file", path.join(repo, "MSG")], repo);
  record(
    absentClosed.status !== 0 && absentClosed.stdout.includes("outside the default set: factory, docs, agents, skills"),
    "absent commitScopes keeps non-default scopes closed with the default-set message",
    absentClosed.stdout,
  );

  // Declared but malformed commitScopes must fail closed — never silently fall back to DEFAULT_SCOPES.
  const cfg = path.join(repo, ".pi", "factory.json");
  const seeded = readJson(cfg);
  const invalid = [[], ["Factory"], [123], "factory", ["", "docs"], ["docs!"], ["docs", 7]];
  for (const bad of invalid) {
    fs.writeFileSync(cfg, `${JSON.stringify({ ...seeded, commitScopes: bad }, null, 2)}\n`);
    fs.writeFileSync(path.join(repo, "MSG"), "feat(factory): would pass under default fallback\n");
    const res = runGuard(["--message-file", path.join(repo, "MSG")], repo);
    record(
      res.status !== 0,
      `invalid commitScopes ${JSON.stringify(bad)} fails closed instead of falling back to default`,
      res.stdout,
    );
    record(
      res.stdout.includes(`invalid commitScopes in ${cfg}`) && !res.stdout.includes("Valid example:"),
      `invalid commitScopes ${JSON.stringify(bad)} names config path and never guesses a fallback scope`,
      res.stdout,
    );
  }

  // Range mode also fails closed on invalid commitScopes.
  fs.writeFileSync(cfg, `${JSON.stringify({ ...seeded, commitScopes: ["api", "bad_scope"] }, null, 2)}\n`);
  const badRange = runGuard(["--range", "HEAD..HEAD", repo], repo);
  record(
    badRange.status !== 0 && badRange.stdout.includes(`invalid commitScopes in ${cfg}`),
    "range mode fails closed on invalid commitScopes naming the config path",
    badRange.stdout,
  );

  // Unreadable nearer .pi/factory.json must fail closed and never walk up to an ancestor config's scopes.
  const parent = workspace();
  fs.mkdirSync(path.join(parent, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(parent, ".pi", "factory.json"),
    `${JSON.stringify({ identity: seeded.identity, commitScopes: ["ancestor"] }, null, 2)}\n`,
  );
  const child = path.join(parent, "child");
  fs.mkdirSync(path.join(child, ".pi"), { recursive: true });
  runGit(child, ["init", "-q", "-b", "main"]);
  runGit(child, ["config", "user.name", seeded.identity.name]);
  runGit(child, ["config", "user.email", seeded.identity.email]);
  const childCfg = path.join(child, ".pi", "factory.json");
  fs.writeFileSync(childCfg, "{broken json\n");
  fs.writeFileSync(path.join(child, "MSG"), "feat(ancestor): tries ancestor scope\n");
  const unreadableNearer = runGuard(["--message-file", path.join(child, "MSG")], child);
  record(
    unreadableNearer.status !== 0 &&
      unreadableNearer.stdout.includes(`unreadable factory config at ${childCfg}`) &&
      !unreadableNearer.stdout.includes("feat(ancestor):") &&
      !unreadableNearer.stdout.includes("Valid example:"),
    "unreadable nearer .pi/factory.json fails closed without falling back to ancestor or default scopes",
    unreadableNearer.stdout,
  );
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

test("a git repo with neither local nor global identity refuses setup by default, and allows explicit --allow-missing-identity override", async () => {
  const repo = tempGitRepo();
  fs.rmSync(path.join(repo, ".pi"), { recursive: true, force: true });
  unsetLocalIdentity(repo);
  const emptyGlobal = emptyGlobalIdentityFile(repo);

  // Path 1 (default): refuse non-zero, install no hooksPath, write no factory.json, name the fix.
  const prevCode = process.exitCode;
  process.exitCode = undefined;
  let errs = [];
  const origErr = console.error;
  console.error = (...a) => errs.push(a.join(" "));
  let logs = [];
  try {
    logs = await withGitEnv({ GIT_CONFIG_GLOBAL: emptyGlobal, GIT_CONFIG_NOSYSTEM: "1" }, () =>
      withLogs(async () => {
        const { run } = harness(repo);
        await run("setup-factory");
      }),
    );
    const combined = `${logs.join("\n")}\n${errs.join("\n")}`;
    record(
      typeof process.exitCode === "number" && process.exitCode !== 0,
      "setup exits non-zero when git identity is missing in a git repo",
      `exitCode=${process.exitCode}`,
    );
    record(
      !fs.existsSync(path.join(repo, ".pi", "factory.json")),
      "setup does not write .pi/factory.json when git identity is missing",
      "factory.json exists",
    );
    const hooksPath = spawnSync("git", ["-C", repo, "config", "--local", "--get", "core.hooksPath"], { encoding: "utf8" }).stdout.trim();
    record(
      hooksPath === "",
      "setup does not install core.hooksPath when git identity is missing",
      `core.hooksPath=${hooksPath}`,
    );
    record(
      combined.includes("git config user.name") && combined.includes("git config user.email"),
      "setup names the git config user.name / user.email fix",
      combined,
    );
    record(
      combined.includes("--allow-missing-identity"),
      "setup names the --allow-missing-identity override flag",
      combined,
    );
  } finally {
    console.error = origErr;
    process.exitCode = prevCode;
  }

  // Path 2 (explicit override): succeeds, writes config without identity, exits 0.
  const prevCode2 = process.exitCode;
  process.exitCode = undefined;
  try {
    const overrideLogs = await withGitEnv({ GIT_CONFIG_GLOBAL: emptyGlobal, GIT_CONFIG_NOSYSTEM: "1" }, () =>
      withLogs(async () => {
        const { run } = harness(repo);
        await run("setup-factory", "--allow-missing-identity");
      }),
    );
    const config = readConfig(repo);
    record(
      process.exitCode === undefined || process.exitCode === 0,
      "setup with --allow-missing-identity exits cleanly",
      `exitCode=${process.exitCode}`,
    );
    record(
      !("identity" in config),
      "identity is omitted when --allow-missing-identity is passed without git config identity",
      JSON.stringify(Object.keys(config)),
    );
    record(
      overrideLogs.join("\n").includes('git config user.name "..."'),
      "the repair line is still printed under --allow-missing-identity",
      overrideLogs.join("\n"),
    );
  } finally {
    process.exitCode = prevCode2;
  }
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

test("update with neither recorded nor git identity refuses installing hooks unless --allow-missing-identity is passed", async () => {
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
    // Default update refuses to install hooks when no identity exists.
    const prevCode = process.exitCode;
    process.exitCode = undefined;
    let errs = [];
    const origErr = console.error;
    console.error = (...a) => errs.push(a.join(" "));
    try {
      const logs = await withLogs(async () => {
        const { run } = harness(repo);
        await run("setup-factory");
      });
      const combined = `${logs.join("\n")}\n${errs.join("\n")}`;
      record(
        typeof process.exitCode === "number" && process.exitCode !== 0,
        "update exits non-zero when neither recorded nor git identity exists and hooks would be installed",
        `exitCode=${process.exitCode}`,
      );
      const hooksPath = spawnSync("git", ["-C", repo, "config", "--local", "--get", "core.hooksPath"], { encoding: "utf8" }).stdout.trim();
      record(hooksPath === "", "update does not install core.hooksPath without an identity", `core.hooksPath=${hooksPath}`);
      record(
        combined.includes('git config user.name "..."') && combined.includes("--allow-missing-identity"),
        "update prints the repair line and override flag",
        combined,
      );
      record(fs.readFileSync(cfg, "utf8") === bytes, "no identity write means no config write", "config changed");
    } finally {
      console.error = origErr;
      process.exitCode = prevCode;
    }

    // With explicit override, update proceeds without inventing an identity.
    const prevCode2 = process.exitCode;
    process.exitCode = undefined;
    try {
      const logs = await withLogs(async () => {
        const { run } = harness(repo);
        await run("setup-factory", "--allow-missing-identity");
      });
      const config = readConfig(repo);
      record(!("identity" in config), "no identity key is invented under --allow-missing-identity", JSON.stringify(Object.keys(config)));
      record(
        logs.join("\n").includes('git config user.name "..."'),
        "the existing repair line is printed under --allow-missing-identity",
        logs.join("\n"),
      );
      record(process.exitCode === undefined || process.exitCode === 0, "override update exits cleanly", `exitCode=${process.exitCode}`);
    } finally {
      process.exitCode = prevCode2;
    }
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
  runGit(repo, ["config", "core.hooksPath", TRACKED_HOOKS]);
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  runGit(repo, ["checkout", "-q", "-b", "work"]);
  runGit(repo, ["branch", "-D", "main"]);
  const res = spawnSync("bash", [CHECK_COMMITS, repo], { encoding: "utf8", env: cleanEnv() });
  record(res.status === 0, "check-commits.sh exits 0 when hooks pass and no base resolves", `status ${res.status}`);
  record(
    res.stdout.includes("SKIP: no base branch (origin/HEAD, origin/main, origin/master, main, master) to measure"),
    "the no-base SKIP line is exact",
    res.stdout,
  );
  record(!res.stdout.includes("range clean") && !res.stdout.includes("PASS: check-commits"), "a skipped range never claims a pass", res.stdout);
});

test("check-commits.sh fails broken hooks even when no base or HEAD commit exists, and fails non-git paths", async () => {
  const repo = tempGitRepo();
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  runGit(repo, ["checkout", "-q", "-b", "work"]);
  runGit(repo, ["branch", "-D", "main"]);
  // core.hooksPath is unset -> must FAIL instead of hiding behind the no-base SKIP.
  const noHooks = spawnSync("bash", [CHECK_COMMITS, repo], { encoding: "utf8", env: cleanEnv() });
  record(noHooks.status !== 0, "check-commits.sh fails broken hooks even when no base resolves", `status ${noHooks.status}; ${noHooks.stdout}`);

  const nonGit = workspace();
  const badRepo = spawnSync("bash", [CHECK_COMMITS, nonGit], { encoding: "utf8", env: cleanEnv() });
  record(
    badRepo.status !== 0 && badRepo.stdout.includes("FAIL:") && badRepo.stdout.includes("not a git repo"),
    "check-commits.sh fails instead of skipping on a non-git path",
    `status ${badRepo.status}; ${badRepo.stdout}`,
  );
});

test("check-commits.sh skips with no HEAD commit", async () => {
  const repo = tempGitRepo();
  runGit(repo, ["config", "core.hooksPath", TRACKED_HOOKS]);
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  runGit(repo, ["checkout", "-q", "--orphan", "work"]);
  const res = spawnSync("bash", [CHECK_COMMITS, repo], { encoding: "utf8", env: cleanEnv() });
  record(res.status === 0, "check-commits.sh exits 0 when hooks pass and HEAD has no commit", `status ${res.status}`);
  record(res.stdout.includes("SKIP: no HEAD commit to measure"), "the unborn-HEAD SKIP line is printed", res.stdout);
  record(!res.stdout.includes("range clean") && !res.stdout.includes("PASS: check-commits"), "an unborn HEAD never claims a pass", res.stdout);
});

test("check-commits.sh defaults the repo argument to the cwd and distinguishes empty range from measured pass", async () => {
  const repo = tempGitRepo();
  runGit(repo, ["config", "core.hooksPath", TRACKED_HOOKS]);
  fs.writeFileSync(path.join(repo, "seed.txt"), "s\n");
  runGit(repo, ["add", "seed.txt"]);
  runGit(repo, ["commit", "-q", "-m", "feat(factory): seed"]);
  const res = spawnSync("bash", [CHECK_COMMITS], { encoding: "utf8", cwd: repo, env: cleanEnv() });
  record(res.status === 0, "check-commits.sh works with no repo argument", `status ${res.status}`);
  record(res.stdout.includes("range clean: no commits in range"), "the cwd-default run measures the repo", res.stdout);
  record(
    res.stdout.includes("SKIP: range") && res.stdout.includes("0 commits to check") && !res.stdout.includes("PASS: check-commits"),
    "an empty 0-commit range prints SKIP instead of PASS",
    res.stdout,
  );
});

test("missing pi-subagents prerequisite is caught at setup", async () => {
  const dir = workspace();
  fakeRepo(dir);
  const logs = await withLogs(async () => {
    const { run } = harness(dir, { hostTools: ["read", "bash", "edit", "write"] });
    await run("setup-factory");
  });
  const text = logs.join("\n");
  record(text.includes("pi install npm:pi-subagents"), "setup names the exact pi-subagents install command when missing", text);
  record(!fs.existsSync(path.join(dir, ".pi", "factory.json")), "setup does not write factory.json when pi-subagents is missing", String(fs.existsSync(path.join(dir, ".pi", "factory.json"))));

  const okLogs = await withLogs(async () => {
    const { run } = harness(dir, { hostTools: ["read", "bash", "subagent"] });
    await run("setup-factory");
  });
  record(fs.existsSync(path.join(dir, ".pi", "factory.json")), "setup succeeds once subagent tool is present", okLogs.join("\n"));

  const updLogs = await withLogs(async () => {
    const { run } = harness(dir, { hostTools: ["read", "bash"] });
    await run("setup-factory");
  });
  const updText = updLogs.join("\n");
  record(updText.includes("pi install npm:pi-subagents"), "update mode flags missing pi-subagents", updText);
  record(updText.includes("Still needs a human:") && updText.includes("pi-subagents"), "update mode lists missing pi-subagents as needing a human", updText);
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

test("same-turn parallel recordReview and canMerge sees the committed cold review", async () => {
  const dir = gitLaneRepo();
  withCheck(dir, "test -f README.md");
  // Add a tiny async delay on git commands so recordReview's git rev-parse/show yields while
  // canMerge would otherwise race ahead against the uncommitted ledger.
  const asyncBash = (command) =>
    new Promise((resolve) => setTimeout(() => resolve(realBash(dir)(command)), 15));
  const { call } = harness(dir, { bashResult: asyncBash, sessionId: "author-race1" });
  await call("ensureWorktree", { taskId: "race-rev" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "race-rev");
  fs.writeFileSync(path.join(lane, "work.txt"), "hello\n");
  runGit(lane, ["add", "-A"]);
  runGit(lane, ["commit", "-q", "-m", "feat: parallel review race"]);
  const sha = runGit(lane, ["rev-parse", "HEAD"]).trim();

  await call("planVerdict", { taskId: "race-rev", size: "small", why: "parallel race test" });
  await call("setStatus", { taskId: "race-rev", status: "reviewing", commit: sha });
  await call("runCheck", { taskId: "race-rev" });

  // Emit recordReview and canMerge concurrently in the same parallel tool turn.
  const [reviewOut, gateOut] = await Promise.all([
    call("recordReview", {
      taskId: "race-rev",
      commit: sha,
      ok: true,
      reviewerSessionId: "reviewer-race1",
      ...axes(),
      summary: "Standards PASS, Spec PASS, Verify PASS",
    }),
    call("canMerge", { taskId: "race-rev" }),
  ]);
  record(
    reviewOut.includes(`Recorded cold review for "race-rev" at ${sha}: ok=true`),
    "parallel recordReview commits the cold review verdict",
    reviewOut,
  );
  record(
    gateOut.includes(`Task "race-rev" meets the merge gate at ${sha}`) &&
      !gateOut.includes("lacks a cold review"),
    "parallel canMerge sees the committed cold review instead of stale state",
    gateOut,
  );
});

test("same-turn parallel mergeTask and cleanupTask sees merged state and removes branch (and reverse order refuses cleanly)", async () => {
  // Case 1: mergeTask and cleanupTask emitted in parallel (same turn).
  const dir = gitLaneRepo();
  withCheck(dir, "test -f README.md");
  const asyncBash = (command) =>
    new Promise((resolve) => setTimeout(() => resolve(realBash(dir)(command)), 15));
  const { call } = harness(dir, { bashResult: asyncBash, sessionId: "author-race2" });
  await call("ensureWorktree", { taskId: "race-mc" });
  const lane = path.join(dir, ".pi", "factory", "worktrees", "race-mc");
  fs.writeFileSync(path.join(lane, "merged.txt"), "done\n");
  runGit(lane, ["add", "-A"]);
  runGit(lane, ["commit", "-q", "-m", "feat: parallel merge+cleanup"]);
  const sha = runGit(lane, ["rev-parse", "HEAD"]).trim();

  await call("planVerdict", { taskId: "race-mc", size: "small", why: "parallel merge/cleanup race" });
  await call("setStatus", { taskId: "race-mc", status: "reviewing", commit: sha });
  await call("runCheck", { taskId: "race-mc" });
  await call("recordReview", { taskId: "race-mc", commit: sha, ok: true, reviewerSessionId: "reviewer-race2", ...axes() });
  // Land the commit on main before calling mergeTask + cleanupTask in parallel.
  runGit(dir, ["merge", "--ff-only", sha]);

  const [mergeOut, cleanOut] = await Promise.all([
    call("mergeTask", { taskId: "race-mc" }),
    call("cleanupTask", { taskId: "race-mc" }),
  ]);
  record(
    mergeOut.includes(`Task "race-mc" meets the merge gate at ${sha}`),
    "parallel mergeTask confirms the merge",
    mergeOut,
  );
  record(
    cleanOut.includes('Task "race-mc" merged. Resources released.') && !cleanOut.includes("still reviewing"),
    "parallel cleanupTask sees status === merged instead of stale reviewing",
    cleanOut,
  );
  record(!fs.existsSync(lane), "parallel cleanupTask removes the worktree", String(fs.existsSync(lane)));
  const localBranch = spawnSync("git", ["-C", dir, "show-ref", "--verify", "--quiet", "refs/heads/factory/race-mc"]);
  record(
    localBranch.status !== 0,
    "parallel cleanupTask deletes the local lane branch instead of leaving it behind",
    `show-ref exit=${localBranch.status}`,
  );

  // Case 2: reverse order (cleanupTask issued before mergeTask in the same parallel turn)
  // must either complete both safely or refuse cleanly with a clear message, never silently skip
  // branch deletion while claiming resources were released.
  const dir2 = gitLaneRepo();
  withCheck(dir2, "test -f README.md");
  const asyncBash2 = (command) =>
    new Promise((resolve) => setTimeout(() => resolve(realBash(dir2)(command)), 15));
  const h2 = harness(dir2, { bashResult: asyncBash2, sessionId: "author-race3" });
  await h2.call("ensureWorktree", { taskId: "race-cm" });
  const lane2 = path.join(dir2, ".pi", "factory", "worktrees", "race-cm");
  fs.writeFileSync(path.join(lane2, "merged2.txt"), "done2\n");
  runGit(lane2, ["add", "-A"]);
  runGit(lane2, ["commit", "-q", "-m", "feat: reverse parallel cleanup+merge"]);
  const sha2 = runGit(lane2, ["rev-parse", "HEAD"]).trim();

  await h2.call("planVerdict", { taskId: "race-cm", size: "small", why: "reverse order merge/cleanup" });
  await h2.call("setStatus", { taskId: "race-cm", status: "reviewing", commit: sha2 });
  await h2.call("runCheck", { taskId: "race-cm" });
  await h2.call("recordReview", { taskId: "race-cm", commit: sha2, ok: true, reviewerSessionId: "reviewer-race3", ...axes() });
  runGit(dir2, ["merge", "--ff-only", sha2]);

  const [cleanFirst, mergeSecond] = await Promise.all([
    h2.call("cleanupTask", { taskId: "race-cm" }),
    h2.call("mergeTask", { taskId: "race-cm" }),
  ]);
  const branch2 = spawnSync("git", ["-C", dir2, "show-ref", "--verify", "--quiet", "refs/heads/factory/race-cm"]);
  const cleanRefused = cleanFirst.startsWith("Refused:");
  const cleanMergedAndDeleted =
    cleanFirst.includes('Task "race-cm" merged. Resources released.') &&
    !fs.existsSync(lane2) &&
    branch2.status !== 0;
  record(
    mergeSecond.includes(`Task "race-cm" meets the merge gate at ${sha2}`),
    "reverse-order parallel mergeTask still confirms the merge",
    mergeSecond,
  );
  record(
    cleanRefused || cleanMergedAndDeleted,
    "reverse-order parallel cleanupTask either refuses cleanly or sees merged state and deletes the branch (never silently skips)",
    JSON.stringify({ cleanFirst, laneExists: fs.existsSync(lane2), branchExit: branch2.status }),
  );
  if (cleanRefused) {
    record(
      fs.existsSync(lane2) && branch2.status === 0,
      "when reverse-order cleanupTask refuses, it leaves worktree and branch intact until cleanup runs after merge",
      JSON.stringify({ laneExists: fs.existsSync(lane2), branchExit: branch2.status }),
    );
    const followUpClean = await h2.call("cleanupTask", { taskId: "race-cm" });
    const branchAfter = spawnSync("git", ["-C", dir2, "show-ref", "--verify", "--quiet", "refs/heads/factory/race-cm"]);
    record(
      followUpClean.includes('Task "race-cm" merged. Resources released.') &&
        !fs.existsSync(lane2) &&
        branchAfter.status !== 0,
      "re-running cleanupTask after merge cleans both worktree and local branch",
      JSON.stringify({ followUpClean, laneExists: fs.existsSync(lane2), branchExit: branchAfter.status }),
    );
  }
});

test("direct durable updateTask and readTask on the same scope serialise without stale reads", async () => {
  const dir = workspace();
  const durable = durableOf(mod);
  await durable.updateTask(dir, "d-race", (t) => {
    t.status = "running";
  });
  const [updated, observed] = await Promise.all([
    durable.updateTask(dir, "d-race", async (t) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      t.status = "reviewing";
      t.commit = "abcdef1";
    }),
    durable.readTask(dir, "d-race"),
  ]);
  record(
    updated.task.status === "reviewing" && updated.task.commit === "abcdef1",
    "durable updateTask commits after an async change callback",
    JSON.stringify(updated.task),
  );
  record(
    observed?.status === "reviewing" && observed?.commit === "abcdef1",
    "concurrent durable readTask waits for the in-flight updateTask and observes committed state",
    JSON.stringify(observed),
  );
});

test("runCheck is portable when timeout/gtimeout are absent on PATH and names the timeout runner", async () => {
  const dir = gitLaneRepo();
  withCheck(dir, "echo portable-pass");
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-no-timeout-"));
  dirs.push(binDir);
  for (const bin of ["bash", "git", "head", "tail", "sleep", "kill", "rm", "mktemp", "echo", "printf", "test"]) {
    const found = spawnSync("which", [bin], { encoding: "utf8" }).stdout.trim();
    if (found) fs.symlinkSync(found, path.join(binDir, bin));
  }
  const pathlessBash = (command) => {
    const res = spawnSync("bash", ["-c", command], {
      encoding: "utf8",
      cwd: dir,
      env: { ...cleanEnv(), PATH: binDir },
    });
    return `${res.stdout ?? ""}${res.stderr ?? ""}`;
  };
  const { call } = harness(dir, { bashResult: pathlessBash });
  await call("planVerdict", { taskId: "port-pass", size: "small", why: "portability probe" });
  const passOut = await call("runCheck", { taskId: "port-pass" });
  const passTask = await readTaskFile(dir, "port-pass");
  record(
    passTask.check?.ok === true && passTask.check?.exitCode === 0,
    "runCheck succeeds via the fallback path when timeout and gtimeout are absent on PATH",
    JSON.stringify({ passOut, check: passTask.check }),
  );
  record(
    passOut.includes("passed") && passOut.includes("bash-fallback"),
    "runCheck reports the fallback timeout runner when timeout/gtimeout are absent",
    passOut,
  );

  // Failing check must also name the timeout runner used.
  withCheck(dir, "echo portable-fail; exit 7");
  await call("planVerdict", { taskId: "port-fail", size: "small", why: "portability failure probe" });
  const failOut = await call("runCheck", { taskId: "port-fail" });
  const failTask = await readTaskFile(dir, "port-fail");
  record(
    failTask.check?.ok === false && failTask.check?.exitCode === 7,
    "runCheck records the command exit code through the fallback path",
    JSON.stringify({ failOut, check: failTask.check }),
  );
  record(
    failOut.includes("failed") && failOut.includes("exit 7") && failOut.includes("bash-fallback"),
    "failing runCheck names the timeout runner used (bash-fallback)",
    failOut,
  );

  // Actual timeout kill on bash-fallback returns 124 even when the child traps SIGTERM and exits 0.
  withCheck(dir, 'trap "exit 0" TERM; sleep 5 & wait $!');
  const fastTimeoutBash = (command) => {
    const fast = command.replace("run_with_timeout 900", "run_with_timeout 1");
    const res = spawnSync("bash", ["-c", fast], {
      encoding: "utf8",
      cwd: dir,
      env: { ...cleanEnv(), PATH: binDir },
    });
    return `${res.stdout ?? ""}${res.stderr ?? ""}`;
  };
  const timeoutH = harness(dir, { bashResult: fastTimeoutBash });
  await timeoutH.call("planVerdict", { taskId: "port-timeout", size: "small", why: "timeout kill probe" });
  const timeoutOut = await timeoutH.call("runCheck", { taskId: "port-timeout" });
  const timeoutTask = await readTaskFile(dir, "port-timeout");
  record(
    timeoutTask.check?.ok === false && timeoutTask.check?.exitCode === 124,
    "bash-fallback timeout kill returns exit 124 even when child traps SIGTERM and exits 0",
    JSON.stringify({ timeoutOut, check: timeoutTask.check }),
  );

  // When mktemp fails in bash-fallback (unwritable TMPDIR), run_with_timeout fails closed (exit 125)
  // instead of proceeding with flag="" and coercing a SIGTERM-trapping child into exit 0.
  const brokenTmpBash = (command) => {
    const fast = command.replace("run_with_timeout 900", "run_with_timeout 1");
    const res = spawnSync("bash", ["-c", fast], {
      encoding: "utf8",
      cwd: dir,
      env: { ...cleanEnv(), PATH: binDir, TMPDIR: "/nonexistent-factory-tmpdir" },
    });
    return `${res.stdout ?? ""}${res.stderr ?? ""}`;
  };
  const mktempH = harness(dir, { bashResult: brokenTmpBash });
  await mktempH.call("planVerdict", { taskId: "port-mktemp-fail", size: "small", why: "mktemp fail-closed probe" });
  const mktempOut = await mktempH.call("runCheck", { taskId: "port-mktemp-fail" });
  const mktempTask = await readTaskFile(dir, "port-mktemp-fail");
  record(
    mktempTask.check?.ok === false && mktempTask.check?.exitCode === 125 && mktempOut.includes("mktemp"),
    "bash-fallback fails closed with exit 125 and clear message when mktemp fails",
    JSON.stringify({ mktempOut, check: mktempTask.check }),
  );

  // When gtimeout is present (and GNU timeout is absent), gtimeout is preferred over bash-fallback.
  const gtimeoutDir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-gtimeout-"));
  dirs.push(gtimeoutDir);
  for (const entry of fs.readdirSync(binDir)) {
    fs.symlinkSync(path.join(binDir, entry), path.join(gtimeoutDir, entry));
  }
  const realTimeout = spawnSync("which", ["timeout"], { encoding: "utf8" }).stdout.trim();
  if (realTimeout) {
    fs.symlinkSync(realTimeout, path.join(gtimeoutDir, "gtimeout"));
    withCheck(dir, "echo gtimeout-pass");
    const gtimeoutBash = (command) => {
      const res = spawnSync("bash", ["-c", command], {
        encoding: "utf8",
        cwd: dir,
        env: { ...cleanEnv(), PATH: gtimeoutDir },
      });
      return `${res.stdout ?? ""}${res.stderr ?? ""}`;
    };
    const gH = harness(dir, { bashResult: gtimeoutBash });
    await gH.call("planVerdict", { taskId: "port-gtimeout", size: "small", why: "gtimeout probe" });
    const gOut = await gH.call("runCheck", { taskId: "port-gtimeout" });
    const gTask = await readTaskFile(dir, "port-gtimeout");
    record(
      gTask.check?.ok === true && gOut.includes("gtimeout"),
      "runCheck selects gtimeout when timeout is absent and gtimeout is on PATH",
      gOut,
    );
  }
});

test("runCheck, recordReview, and canMerge fail closed on unreadable .pi/factory.json and reject empty CHECK exit codes", async () => {
  // 1A: malformed .pi/factory.json must never be treated as "no check configured".
  const dir = gitLaneRepo();
  const sha = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "factory.json"), "{broken json\n");
  const realBash = (command) => {
    const res = spawnSync("bash", ["-c", command], { encoding: "utf8", cwd: dir });
    return `${res.stdout ?? ""}${res.stderr ?? ""}`;
  };
  const h = harness(dir, { bashResult: realBash, sessionId: "head-1" });
  await h.call("planVerdict", { taskId: "bad-cfg", size: "small", why: "unreadable config check" });
  await h.call("setStatus", { taskId: "bad-cfg", status: "reviewing", commit: sha, authorSessionId: "worker-1" });

  const rcOut = await h.call("runCheck", { taskId: "bad-cfg" });
  record(
    rcOut.includes("Refused:") && rcOut.includes("unreadable factory config") && !rcOut.includes("No check configured"),
    "runCheck refuses an unreadable .pi/factory.json instead of claiming no check is configured",
    rcOut,
  );

  const revOut = await h.call("recordReview", {
    taskId: "bad-cfg",
    commit: sha,
    ok: true,
    reviewerSessionId: "reviewer-1",
    standards: { ok: true, findings: "clean" },
    spec: { ok: true, findings: "matches" },
  });
  record(
    revOut.includes("Refused:") && revOut.includes("unreadable factory config"),
    "recordReview refuses approving review when .pi/factory.json is unreadable",
    revOut,
  );

  const cmOut = await h.call("canMerge", { taskId: "bad-cfg" });
  record(
    !cmOut.includes("meets the merge gate") && cmOut.includes("unreadable factory config"),
    "canMerge fails closed when .pi/factory.json is unreadable",
    cmOut,
  );

  // 1B: empty exit code in CHECK:<sha>:::bash-fallback must not parse as Number("") === 0 (PASS).
  withCheck(dir, "false");
  const emptyCodeH = harness(dir, {
    bashResult: (command) =>
      command.includes("run_with_timeout") ? `CHECK:${sha}:::bash-fallback\n` : realBash(command),
  });
  await emptyCodeH.call("planVerdict", { taskId: "empty-code", size: "small", why: "empty exit code check" });
  const emptyOut = await emptyCodeH.call("runCheck", { taskId: "empty-code" });
  const emptyTask = await readTaskFile(dir, "empty-code");
  record(
    emptyOut.includes("no valid CHECK line") && !emptyOut.includes("passed") && emptyTask.check == null,
    "runCheck rejects an empty exit-code CHECK marker instead of coercing it to exit 0",
    JSON.stringify({ emptyOut, check: emptyTask.check }),
  );
});

test("/factory status opens the durable store and fails loudly when pi-durable is missing", async () => {
  // 1. Healthy store: status opens the store and exits cleanly without setting non-zero exitCode.
  const okDir = workspace();
  const prevCode = process.exitCode;
  process.exitCode = undefined;
  try {
    const okLogs = await withLogs(async () => {
      const { run } = harness(okDir);
      await run("factory", "status");
    });
    const okText = okLogs.join("\n");
    record(
      okText.includes(`Factory mode off for ${okDir}. Durable store: `) && (process.exitCode === undefined || process.exitCode === 0),
      "/factory status succeeds and names the durable store when pi-durable is installed",
      JSON.stringify({ okText, exitCode: process.exitCode }),
    );
    record(
      fs.existsSync(path.join(okDir, ".pi", "factory", "durable", "factory.sqlite")),
      "/factory status actually opens the durable SQLite store",
      "factory.sqlite missing",
    );
  } finally {
    process.exitCode = prevCode;
  }

  // 2. Missing pi-durable: status fails loudly with the install line and sets non-zero exitCode in print mode.
  const brokenDir = workspace();
  const withoutDurable = await freshModuleWithoutDurable();
  const prevCode2 = process.exitCode;
  process.exitCode = undefined;
  let threw = null;
  let logs = [];
  let errs = [];
  const origErr = console.error;
  console.error = (...a) => errs.push(a.join(" "));
  try {
    const { run } = harness(brokenDir, { hasUI: false }, withoutDurable);
    logs = await withLogs(async () => {
      try {
        await run("factory", "status");
      } catch (err) {
        threw = err;
      }
    });
    const combined = `${logs.join("\n")}\n${errs.join("\n")}\n${threw ? threw.message : ""}`;
    record(
      combined.includes("Durable store unavailable") && combined.includes("npm install @earendil-works/pi-durable@1.6.0"),
      "/factory status surfaces the install line when pi-durable cannot be loaded",
      combined,
    );
    record(
      !combined.includes(`Factory mode off for ${brokenDir}`),
      "/factory status does not claim a healthy status when the durable store failed to open",
      combined,
    );
    record(
      Boolean(threw) || (typeof process.exitCode === "number" && process.exitCode !== 0),
      "/factory status fails loudly (non-zero exitCode or thrown error) when pi-durable is missing",
      JSON.stringify({ threw: threw?.message ?? null, exitCode: process.exitCode }),
    );
  } finally {
    console.error = origErr;
    process.exitCode = prevCode2;
  }
});

test("head dispatch call uses top-level skill=false and is accepted by installed pi-subagents (or skips cleanly when absent)", async () => {
  const dir = workspace();
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "factory.json"), JSON.stringify({ scopeDir: dir }) + "\n");
  const { run, emit } = harness(dir);
  await withLogs(() => run("factory", "on"));
  const injected = await emit("before_agent_start", { systemPrompt: "BASE" });
  const prompt = injected?.systemPrompt ?? "";
  record(
    !prompt.includes("options={ skill") && !prompt.includes("options.skill"),
    "injected head prompt never instructs options={ skill: ... } or options.skill",
    prompt.match(/options[.=][^\n]{0,60}/)?.[0] ?? "",
  );
  record(
    prompt.includes("skill=false") || prompt.includes("skill: false"),
    "injected head prompt instructs top-level skill=false",
    prompt.slice(0, 400),
  );
  record(
    !prompt.includes("never wrapped in an options object") && !prompt.includes("never nested under `options`"),
    "injected head prompt does not carry the false options prohibition",
    prompt.match(/never (?:wrapped|nested)[^\n]{0,60}/)?.[0] ?? "",
  );

  // Docs agree: none of the shipped briefs/skills contradict the dispatch shape.
  const headMd = fs.readFileSync(path.join(PACKAGE_ROOT, "agents", "head.md"), "utf8");
  record(
    !headMd.includes("options={ skill") && !headMd.includes("options.skill"),
    "agents/head.md never instructs options={ skill: ... } or options.skill",
    headMd.match(/options[.=][^\n]{0,60}/)?.[0] ?? "",
  );
  record(
    headMd.includes("skill=false"),
    "agents/head.md documents top-level skill=false",
    headMd.slice(0, 400),
  );
  record(
    !headMd.includes("never nested under `options`") && !headMd.includes("never wrapped in an options object"),
    "agents/head.md does not forbid pi-subagents options wrapper",
    headMd.match(/never (?:wrapped|nested)[^\n]{0,60}/)?.[0] ?? "",
  );
  for (const rel of [
    "skills/verify-factory/SKILL.md",
    "skills/verify-factory/features/head-dispatch-merge-gate.md",
  ]) {
    const text = fs.readFileSync(path.join(PACKAGE_ROOT, rel), "utf8");
    record(
      !text.includes("options={ skill") && !text.includes("options.skill"),
      `${rel} does not contradict the head dispatch shape with options.skill`,
      text.match(/options[.=][^\n]{0,60}/)?.[0] ?? "",
    );
  }

  // Behavioural compatibility probe against the installed pi-subagents plugin, when present
  // and loadable. Asserts the head's documented dispatch call is accepted without error rather
  // than pinning any internal schema layout; skips honestly when the plugin or its internals
  // cannot be resolved in the current environment.
  const piAgentDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
  const pluginDir = path.join(piAgentDir, "npm", "node_modules", "pi-subagents");
  const schemaFile = path.join(pluginDir, "src", "extension", "schemas.js");
  const optionsFile = path.join(pluginDir, "src", "extension", "subagent-options.js");
  const publicExecFile = path.join(pluginDir, "src", "extension", "public-execution.js");
  if (!fs.existsSync(pluginDir)) {
    console.log(`SKIP: pi-subagents compatibility check: plugin not installed under ${piAgentDir}`);
    return;
  }
  if (!fs.existsSync(schemaFile)) {
    console.log(`SKIP: pi-subagents compatibility check: internal schema module not present at ${schemaFile}`);
    return;
  }
  const typeboxDir = findTypeboxDir();
  if (!typeboxDir) {
    console.log("SKIP: pi-subagents compatibility check: typebox could not be resolved to validate the call");
    return;
  }
  ensureTypeboxResolveHook(typeboxDir);
  let SubagentParams;
  let SubagentFlatParams;
  let Value;
  let flattenSubagentToolOptions = null;
  let normalizePublicSubagentExecution = null;
  try {
    ({ SubagentParams, SubagentFlatParams } = await import(pathToFileURL(schemaFile).href));
    ({ Value } = await import("typebox/value"));
    if (fs.existsSync(optionsFile)) {
      ({ flattenSubagentToolOptions } = await import(pathToFileURL(optionsFile).href));
    }
    if (fs.existsSync(publicExecFile)) {
      ({ normalizePublicSubagentExecution } = await import(pathToFileURL(publicExecFile).href));
    }
  } catch (error) {
    console.log(`SKIP: pi-subagents compatibility check: plugin internals unavailable (${error?.message ?? String(error)})`);
    return;
  }

  const headCall = {
    agent: "delegate",
    task: "Run task in lane",
    async: false,
    cwd: path.join(dir, ".pi", "factory", "worktrees", "demo"),
    skill: false,
  };
  let schemaAccepted = false;
  let flattened = headCall;
  let flattenError = null;
  let flatAccepted = true;
  let publicAccepted = true;
  let publicError = null;
  let effectiveSkill = headCall.skill;
  try {
    schemaAccepted = Boolean(SubagentParams && Value?.Check?.(SubagentParams, headCall));
    if (typeof flattenSubagentToolOptions === "function") {
      flattened = flattenSubagentToolOptions(headCall);
    }
    if (SubagentFlatParams) {
      flatAccepted = Boolean(Value?.Check?.(SubagentFlatParams, flattened));
    }
    if (typeof normalizePublicSubagentExecution === "function") {
      const normalized = normalizePublicSubagentExecution(flattened);
      publicAccepted = normalized?.ok === true;
      publicError = normalized?.error ?? null;
      if (normalized?.params) effectiveSkill = normalized.params.skill;
    } else {
      effectiveSkill = flattened?.skill;
    }
  } catch (error) {
    flattenError = error?.message ?? String(error);
  }
  record(
    schemaAccepted && !flattenError && flatAccepted && publicAccepted && effectiveSkill === false,
    "installed pi-subagents accepts the head's documented dispatch call with top-level skill=false",
    JSON.stringify({ schemaAccepted, flattenError, flatAccepted, publicAccepted, publicError, effectiveSkill }),
  );
});

test("gate exits 0 with an honest SKIP line when PI_CODING_AGENT_DIR is a minimal temp dir", async () => {
  if (process.env.FACTORY_GATE_NESTED) return; // avoid recursive gate execution
  const minimalAgentDir = workspace();
  const gate = spawnSync("bash", [path.join(PACKAGE_ROOT, "scripts", "verify-factory.sh")], {
    encoding: "utf8",
    cwd: PACKAGE_ROOT,
    env: {
      ...cleanEnv(),
      PI_CODING_AGENT_DIR: minimalAgentDir,
      FACTORY_GATE_NESTED: "1",
    },
  });
  record(
    gate.status === 0,
    "verify-factory.sh exits 0 with a minimal PI_CODING_AGENT_DIR",
    `status=${gate.status}; tail=${gate.stdout.slice(-400)}`,
  );
  record(
    gate.stdout.includes("SKIP: pi-subagents compatibility check:"),
    "verify-factory.sh surfaces an honest SKIP line when pi-subagents is absent from PI_CODING_AGENT_DIR",
    gate.stdout.slice(-600),
  );
});

test("cleanupTask refuses to claim Resources released when remote deletion, ls-remote check, or local branch deletion fails", async () => {
  // 1. Remote branch deletion rejected by origin pre-receive hook:
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-cleanup-honest-"));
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
  const { call, tools, ctx } = harness(dir, { bashResult: realBash(dir) });
  const callRaw = async (name, params) => tools.get(name).execute("id", params, null, null, ctx);

  await call("ensureWorktree", { taskId: "rem-reject" });
  const lane1 = path.join(dir, ".pi", "factory", "worktrees", "rem-reject");
  fs.writeFileSync(path.join(lane1, "a.txt"), "a\n");
  runGit(lane1, ["add", "-A"]);
  runGit(lane1, ["commit", "-q", "-m", "feat: a"]);
  const tip1 = runGit(lane1, ["rev-parse", "HEAD"]).trim();
  runGit(lane1, ["push", "-q", "-u", "origin", "factory/rem-reject"]);
  await call("planVerdict", { taskId: "rem-reject", size: "small", why: "remote reject" });
  await call("setStatus", { taskId: "rem-reject", status: "reviewing", commit: tip1, authorSessionId: "a1" });
  await call("runCheck", { taskId: "rem-reject" });
  await call("recordReview", { taskId: "rem-reject", commit: tip1, ok: true, reviewerSessionId: "r1", ...axes() });

  runGit(root, ["clone", "-q", bare, merger]);
  runGit(merger, ["config", "user.name", "Human"]);
  runGit(merger, ["config", "user.email", "h@example.com"]);
  runGit(merger, ["merge", "--no-ff", "-q", "origin/factory/rem-reject", "-m", "Merge"]);
  runGit(merger, ["push", "-q", "origin", "main"]);
  runGit(dir, ["pull", "--ff-only", "-q", "origin", "main"]);
  await call("mergeTask", { taskId: "rem-reject" });

  // Plant a pre-receive hook rejecting branch deletion on bare origin.
  fs.writeFileSync(
    path.join(bare, "hooks", "pre-receive"),
    "#!/usr/bin/env bash\necho 'branch protection: cannot delete' >&2\nexit 1\n",
    { mode: 0o755 },
  );
  const res1 = await callRaw("cleanupTask", { taskId: "rem-reject" });
  const text1 = res1.content.map((c) => c.text).join(" ");
  const task1 = await readTaskFile(dir, "rem-reject");
  record(
    text1.includes("Cleanup incomplete") &&
      text1.includes("Resources were not released.") &&
      !text1.includes("Resources released.") &&
      text1.includes("remoteBranch=failed"),
    "cleanupTask reports incomplete and refuses Resources released when remote branch delete fails",
    text1,
  );
  record(
    res1.details?.incomplete === true &&
      res1.details?.released === false &&
      res1.details?.resources?.localBranch?.status === "deleted" &&
      res1.details?.resources?.remoteBranch?.status === "failed",
    "cleanupTask details report per-resource status and incomplete=true on remote delete failure",
    JSON.stringify(res1.details),
  );
  record(task1.lane?.state === "dead", "failed remote delete records lane.state as dead, not removed", JSON.stringify(task1.lane));
  fs.unlinkSync(path.join(bare, "hooks", "pre-receive"));

  // 2. Ambiguous / unreachable ls-remote (broken origin URL): must fail, not succeed.
  await call("ensureWorktree", { taskId: "rem-ambig" });
  const lane2 = path.join(dir, ".pi", "factory", "worktrees", "rem-ambig");
  fs.writeFileSync(path.join(lane2, "b.txt"), "b\n");
  runGit(lane2, ["add", "-A"]);
  runGit(lane2, ["commit", "-q", "-m", "feat: b"]);
  const tip2 = runGit(lane2, ["rev-parse", "HEAD"]).trim();
  runGit(lane2, ["push", "-q", "-u", "origin", "factory/rem-ambig"]);
  await call("planVerdict", { taskId: "rem-ambig", size: "small", why: "remote ambig" });
  await call("setStatus", { taskId: "rem-ambig", status: "reviewing", commit: tip2, authorSessionId: "a2" });
  await call("runCheck", { taskId: "rem-ambig" });
  await call("recordReview", { taskId: "rem-ambig", commit: tip2, ok: true, reviewerSessionId: "r2", ...axes() });
  runGit(merger, ["fetch", "-q", "origin"]);
  runGit(merger, ["merge", "--no-ff", "-q", "origin/factory/rem-ambig", "-m", "Merge 2"]);
  runGit(merger, ["push", "-q", "origin", "main"]);
  runGit(dir, ["pull", "--ff-only", "-q", "origin", "main"]);
  await call("mergeTask", { taskId: "rem-ambig" });
  runGit(dir, ["remote", "set-url", "origin", path.join(root, "does-not-exist.git")]);
  const res2 = await callRaw("cleanupTask", { taskId: "rem-ambig" });
  const text2 = res2.content.map((c) => c.text).join(" ");
  record(
    text2.includes("Cleanup incomplete") &&
      text2.includes("Resources were not released.") &&
      !text2.includes("Resources released.") &&
      res2.details?.resources?.remoteBranch?.status === "failed",
    "cleanupTask treats an unreachable/ambiguous ls-remote as failure, not success",
    text2,
  );
  runGit(dir, ["remote", "set-url", "origin", bare]);

  // 3. Local branch deletion fails (simulated branch lock leaving refs/heads/factory/loc-fail intact).
  await call("ensureWorktree", { taskId: "loc-fail" });
  const lane3 = path.join(dir, ".pi", "factory", "worktrees", "loc-fail");
  fs.writeFileSync(path.join(lane3, "c.txt"), "c\n");
  runGit(lane3, ["add", "-A"]);
  runGit(lane3, ["commit", "-q", "-m", "feat: c"]);
  const tip3 = runGit(lane3, ["rev-parse", "HEAD"]).trim();
  runGit(lane3, ["push", "-q", "-u", "origin", "factory/loc-fail"]);
  await call("planVerdict", { taskId: "loc-fail", size: "small", why: "local fail" });
  await call("setStatus", { taskId: "loc-fail", status: "reviewing", commit: tip3, authorSessionId: "a3" });
  await call("runCheck", { taskId: "loc-fail" });
  await call("recordReview", { taskId: "loc-fail", commit: tip3, ok: true, reviewerSessionId: "r3", ...axes() });
  runGit(merger, ["fetch", "-q", "origin"]);
  runGit(merger, ["merge", "--no-ff", "-q", "origin/factory/loc-fail", "-m", "Merge 3"]);
  runGit(merger, ["push", "-q", "origin", "main"]);
  runGit(dir, ["pull", "--ff-only", "-q", "origin", "main"]);
  const merged3 = await call("mergeTask", { taskId: "loc-fail" });
  record(merged3.includes("meets the merge gate"), "loc-fail mergeTask confirms merge before local delete test", merged3);
  // Simulate branch -D failing (leaving refs/heads/factory/loc-fail intact) via a wrapper over realBash.
  const realExec = realBash(dir);
  const { tools: tools3, ctx: ctx3 } = harness(dir, {
    bashResult: (cmd) => {
      if (String(cmd ?? "").includes("branch -D 'factory/loc-fail'")) {
        return "CLEAN_LOCAL:present:1:1\nerror: simulated branch lock";
      }
      return realExec(cmd);
    },
  });
  const res3 = await tools3.get("cleanupTask").execute("id", { taskId: "loc-fail" }, null, null, ctx3);
  const text3 = res3.content.map((c) => c.text).join(" ");
  record(
    text3.includes("Cleanup incomplete") &&
      text3.includes("localBranch=failed") &&
      !text3.includes("Resources released.") &&
      res3.details?.resources?.localBranch?.status === "failed",
    "cleanupTask reports localBranch=failed and refuses Resources released when local branch survives",
    text3,
  );
});

test("verify-factory.sh reports unborn-HEAD range check as SKIP, never PASS", async () => {
  if (process.env.FACTORY_GATE_NESTED) return;
  const outer = workspace();
  const pkg = path.join(outer, "pkg");
  fs.mkdirSync(pkg, { recursive: true });
  for (const rel of ["scripts", "extensions", "agents", "skills", "package.json", "node_modules"]) {
    fs.cpSync(path.join(PACKAGE_ROOT, rel), path.join(pkg, rel), { recursive: true, verbatimSymlinks: true });
  }
  runGit(pkg, ["init", "-q", "-b", "main"]);
  runGit(pkg, ["config", "user.name", "Test Dev"]);
  runGit(pkg, ["config", "user.email", "dev@example.com"]);
  runGit(pkg, ["config", "core.hooksPath", path.join(pkg, "scripts", "hooks")]);
  seedIdentity(pkg);
  // Unborn HEAD: no commits yet.
  const gate = spawnSync("bash", [path.join(pkg, "scripts", "verify-factory.sh")], {
    encoding: "utf8",
    cwd: pkg,
    env: { ...cleanEnv(), FACTORY_GATE_NESTED: "1" },
  });
  record(gate.status === 0, "verify-factory.sh exits 0 on unborn HEAD with valid hooks", `status=${gate.status}`);
  record(
    gate.stdout.includes("SKIP: pre-merge range check: repository has no commits (unborn HEAD)") &&
      gate.stdout.includes("NOT A PASS"),
    "unborn-HEAD range check prints loud SKIP (NOT A PASS)",
    gate.stdout.slice(-800),
  );
  record(
    !gate.stdout.includes("PASS: pre-merge range check skipped"),
    "unborn-HEAD range check never prints PASS",
    gate.stdout.slice(-800),
  );
  record(
    gate.stdout.includes("skipped (NOT A FULL PASS)"),
    "verify-factory.sh summary tail reports skipped count",
    gate.stdout.slice(-400),
  );
});

test("doctor.sh reports PASS, SKIP, and FAIL honestly (hook failure, verify SKIPs, explicit --fixture)", async () => {
  if (process.env.FACTORY_GATE_NESTED) return;
  const root = workspace();
  const pkg = path.join(root, "pkg");
  fs.mkdirSync(pkg, { recursive: true });
  for (const rel of ["scripts", "extensions", "agents", "skills", "package.json"]) {
    fs.cpSync(path.join(PACKAGE_ROOT, rel), path.join(pkg, rel), { recursive: true, verbatimSymlinks: true });
  }
  runGit(pkg, ["init", "-q", "-b", "main"]);
  runGit(pkg, ["config", "user.name", "Test Dev"]);
  runGit(pkg, ["config", "user.email", "dev@example.com"]);
  runGit(pkg, ["config", "core.hooksPath", path.join(pkg, "scripts", "hooks")]);
  runGit(pkg, ["remote", "add", "origin", "https://github.com/example/demo.git"]);
  seedIdentity(pkg);
  fs.writeFileSync(path.join(pkg, "seed.txt"), "seed\n");
  runGit(pkg, ["add", "seed.txt"]);
  runGit(pkg, ["commit", "-q", "-m", "feat(factory): seed"]);

  const fakeBin = path.join(root, "bin");
  fs.mkdirSync(fakeBin, { recursive: true });
  const fakeGh = path.join(fakeBin, "gh");
  fs.writeFileSync(
    fakeGh,
    [
      "#!/usr/bin/env bash",
      'if [ "$1" = "auth" ]; then exit 0; fi',
      'if [ "$1" = "repo" ] && [ "$2" = "view" ] && [ "$3" = "example/demo" ]; then echo \'{"visibility":"PUBLIC"}\'; exit 0; fi',
      "exit 1",
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  const envWithGh = { ...cleanEnv(), PATH: `${fakeBin}:${process.env.PATH}` };
  const doctor = path.join(pkg, "skills", "verify-factory", "scripts", "doctor.sh");
  const verify = path.join(pkg, "scripts", "verify-factory.sh");

  // 1. PASS state: hooks ok, verify passes with 0 SKIPs, fixture reachable.
  fs.writeFileSync(verify, "#!/usr/bin/env bash\necho 'PASS: all good'\necho '1 passed, 0 failed'\nexit 0\n", { mode: 0o755 });
  const passRun = spawnSync("bash", [doctor, "--fixture", "example/demo"], { encoding: "utf8", env: envWithGh });
  record(
    passRun.status === 0 &&
      passRun.stdout.includes("ok: verify script passed") &&
      passRun.stdout.includes("ok: repo example/demo visible") &&
      passRun.stdout.includes("STATUS: PASS"),
    "doctor.sh reports STATUS: PASS when hooks, verify (no SKIPs), and explicit --fixture succeed",
    `exit=${passRun.status}\n${passRun.stdout}`,
  );

  // 2. SKIP state: verify exits 0 but emits SKIP lines -> must report SKIP, never "ok: verify script passed".
  fs.writeFileSync(
    verify,
    "#!/usr/bin/env bash\necho 'SKIP: pre-merge range check: clean clone (NOT A PASS — unmeasured)'\necho '1 passed, 0 failed, 1 skipped (NOT A FULL PASS)'\nexit 0\n",
    { mode: 0o755 },
  );
  const skipRun = spawnSync("bash", [doctor, "--fixture", "example/demo"], { encoding: "utf8", env: envWithGh });
  record(
    skipRun.status === 0 &&
      !skipRun.stdout.includes("ok: verify script passed") &&
      skipRun.stdout.includes("SKIP: verify script exited 0 with 1 skipped check(s)") &&
      skipRun.stdout.includes("STATUS: SKIP"),
    "doctor.sh reports STATUS: SKIP (not ok: verify script passed) when verify script has SKIPs",
    `exit=${skipRun.status}\n${skipRun.stdout}`,
  );

  // 3. FAIL state (a): explicit --fixture is unreachable -> must FAIL (exit 1).
  fs.writeFileSync(verify, "#!/usr/bin/env bash\necho '1 passed, 0 failed'\nexit 0\n", { mode: 0o755 });
  const badFixture = spawnSync("bash", [doctor, "--fixture", "missing/repo"], { encoding: "utf8", env: envWithGh });
  record(
    badFixture.status === 1 &&
      badFixture.stdout.includes("FAIL: explicit fixture repo missing/repo unreachable") &&
      badFixture.stdout.includes("STATUS: FAIL"),
    "doctor.sh exits 1 with STATUS: FAIL when explicit --fixture is unreachable",
    `exit=${badFixture.status}\n${badFixture.stdout}`,
  );

  // 4. FAIL state (b): broken core.hooksPath -> must FAIL (exit 1) even if verify exits 0.
  runGit(pkg, ["config", "core.hooksPath", "/nonexistent/hooks"]);
  const badHooks = spawnSync("bash", [doctor, "--fixture", "example/demo"], { encoding: "utf8", env: envWithGh });
  record(
    badHooks.status === 1 &&
      badHooks.stdout.includes("FAIL: hook wiring check exited") &&
      badHooks.stdout.includes("STATUS: FAIL"),
    "doctor.sh exits 1 with STATUS: FAIL when core.hooksPath check fails (not swallowed)",
    `exit=${badHooks.status}\n${badHooks.stdout}`,
  );

  // 5. FAIL state (c): verify script exits non-zero -> must FAIL (exit 1).
  runGit(pkg, ["config", "core.hooksPath", path.join(pkg, "scripts", "hooks")]);
  fs.writeFileSync(verify, "#!/usr/bin/env bash\necho 'FAIL: broken invariant'\nexit 1\n", { mode: 0o755 });
  const badVerify = spawnSync("bash", [doctor, "--fixture", "example/demo"], { encoding: "utf8", env: envWithGh });
  record(
    badVerify.status === 1 &&
      badVerify.stdout.includes("FAIL: verify script exited 1") &&
      badVerify.stdout.includes("STATUS: FAIL"),
    "doctor.sh exits 1 with STATUS: FAIL when verify script exits non-zero",
    `exit=${badVerify.status}\n${badVerify.stdout}`,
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
