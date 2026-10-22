#!/usr/bin/env node
// Deterministic gate: calls the real tool handlers with a stub ctx. No model in the loop.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const SRC_EXT = new URL("../extensions/factory.ts", import.meta.url);

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-mod-"));
  fs.mkdirSync(path.join(dir, "extensions"), { recursive: true });
  fs.copyFileSync(SRC_EXT, path.join(dir, "extensions", "factory.ts"));
  const candidates = [
    "/root/.pi/agent/npm/node_modules",
    ...String(process.env.FACTORY_HOST_MODULES || "").split(":"),
  ].filter((p) => p && fs.existsSync(path.join(p, "typebox")));
  if (!candidates.length) throw new Error("cannot find typebox in the host module dirs");
  fs.symlinkSync(candidates[0], path.join(dir, "node_modules"), "dir");
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}\n');
  return path.join(dir, "extensions", "factory.ts");
}

let mod;
try {
  mod = await import(new URL(`file://${sandbox()}`).href);
} catch (error) {
  console.error(`FAIL: cannot load the extension. ${error.message}`);
  process.exit(1);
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

function harness(cwd) {
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const entries = [];
  mod.default({
    registerTool: (def) => tools.set(def.name, def),
    registerCommand: (name, def) => commands.set(name, def),
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
    on: (name, fn) => handlers.set(name, fn),
    sendUserMessage: async () => {},
  });
  const ctx = {
    cwd,
    hasUI: false,
    tools: [{ name: "bash" }],
    sessionManager: { getBranch: () => entries, getEntries: () => entries },
    ui: { notify: () => {}, confirm: async () => true, select: async (_q, o) => o[0], setStatus: () => {} },
    executeTool: async () => ({ content: [{ type: "text", text: "subagent-stub" }] }),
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
  return { call, run, emit, entries, ctx };
}

function fakeVerify(dir) {
  fs.mkdirSync(path.join(dir, ".pi", "skills", "verify-app"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".pi", "skills", "verify-app", "SKILL.md"),
    "---\nname: verify-app\ndescription: fake\n---\n",
  );
}

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test("builder launch needs a verify skill", async () => {
  const dir = workspace();
  const { call } = harness(dir);
  const refused = await call("launchAgent", { taskId: "t1", role: "builder", task: "build" });
  record(refused.includes("Refused: no verification skill"), "builder refused before a verify skill exists", refused);

  fakeVerify(dir);
  const allowed = await call("launchAgent", { taskId: "t1", role: "builder", task: "build" });
  record(allowed.includes('Launched builder for "t1"'), "builder allowed once a verify skill exists", allowed);
});

test("architecture-sized work needs a plan", async () => {
  const dir = workspace();
  fakeVerify(dir);
  fs.mkdirSync(path.join(dir, ".pi", "factory", "plan"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "factory", "plan", ".required"), "plan needed\n");
  const { call } = harness(dir);

  const refused = await call("launchAgent", { taskId: "t2", role: "builder", task: "build" });
  record(refused.includes("architecture-sized"), "builder refused while the plan is missing", refused);

  fs.writeFileSync(path.join(dir, ".pi", "factory", "plan", "migrate.md"), "# plan\n");
  const allowed = await call("launchAgent", { taskId: "t2", role: "builder", task: "build" });
  record(allowed.includes('Launched builder for "t2"'), "builder allowed once a plan exists", allowed);
});

test("merge gate needs both approvals on one commit", async () => {
  const dir = workspace();
  const { call } = harness(dir);
  await call("launchAgent", { taskId: "m1", role: "head", task: "seed" });
  await call("setStatus", { taskId: "m1", status: "reviewing", commit: "abcdef1" });

  const review = await call("recordApproval", { taskId: "m1", role: "reviewer", commit: "abcdef1", ok: true });
  record(review.includes("Recorded reviewer approval"), "reviewer approval recorded", review);

  const blocked = await call("mergeTask", { taskId: "m1" });
  record(blocked.includes("lacks verifier approval"), "merge blocked without the verifier", blocked);

  const stale = await call("recordApproval", { taskId: "m1", role: "verifier", commit: "1234567", ok: true });
  record(stale.includes("Recorded verifier approval"), "verifier approval recorded on another commit", stale);

  const refused = await call("mergeTask", { taskId: "m1" });
  record(refused.includes("Verifier approval is stale"), "stale verifier approval blocks the merge", refused);

  await call("recordApproval", { taskId: "m1", role: "verifier", commit: "abcdef1", ok: true });
  const merged = await call("mergeTask", { taskId: "m1" });
  record(merged.includes("meets the merge gate at abcdef1"), "merge passes on the exact commit", merged);

  const after = await call("canMerge", { taskId: "m1" });
  record(after.includes("already merged"), "task is merged afterwards", after);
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

  const log = fs.readFileSync(path.join(dir, ".pi", "factory", "tasks", "p1.md"), "utf8");
  record(log.includes("| paused | aaaaaaa"), "task log records the paused event with the commit", log);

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

test("mode input writes the plan obligation", async () => {
  const dir = workspace();
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "factory.json"), '{"scopeDir":"."}\n');
  const { run, emit } = harness(dir);

  await emit("input", { source: "user", text: "migrate zot from swift to react native" });
  record(!fs.existsSync(path.join(dir, ".pi", "factory", "plan", ".required")), "no plan obligation while the mode is off");

  await run("factory");
  await emit("input", { source: "user", text: "migrate zot from swift to react native" });
  record(
    fs.existsSync(path.join(dir, ".pi", "factory", "plan", ".required")),
    "migration text writes the plan obligation in mode",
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
