#!/usr/bin/env node
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") return { url: "data:text/javascript,export const Type={Object:(p,o)=>({type:'object',properties:p,...o}),String:(o)=>({type:'string',...o}),Number:(o)=>({type:'number',...o}),Boolean:(o)=>({type:'boolean',...o}),Optional:(s)=>({...s,optional:true})};", shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { default: factory } = await import(path.join(ROOT, "extensions", "factory.ts"));

let passed = 0;
let failed = 0;

function check(cond, name, detail = "") {
  if (cond) {
    passed += 1;
    console.log(`PASS: ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL: ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function runGit(cwd, args, env = {}) {
  return spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...env },
  });
}

function initRepo(dir, withIdentity = true) {
  runGit(dir, ["init", "-b", "main"]);
  if (withIdentity) {
    runGit(dir, ["config", "user.name", "Test Dev"]);
    runGit(dir, ["config", "user.email", "test@example.com"]);
  }
}

function createHarness(subagentPresent = true) {
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const entries = [];
  const pi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage() {},
    getAllTools() {
      return subagentPresent ? [{ name: "subagent" }] : [{ name: "bash" }];
    },
  };
  factory(pi);
  return { tools, commands, handlers, entries };
}

function makeCtx(cwd, entries = []) {
  return {
    cwd,
    hasUI: false,
    sessionId: "sess-head",
    sessionManager: {
      getSessionId: () => "sess-head",
      getBranch: () => entries,
    },
  };
}

const origExitCode = process.exitCode;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zanish-factory-test-"));

try {
  // 1. Registration check
  const h = createHarness(true);
  check(
    [...h.tools.keys()].sort().join(",") === "commitStatus,recordReview,runCheck",
    `registers exactly 3 lean tools (${[...h.tools.keys()].join(", ")})`,
  );
  check(
    [...h.commands.keys()].sort().join(",") === "factory,setup-factory",
    `registers exactly 2 commands (${[...h.commands.keys()].join(", ")})`,
  );

  // 2. Prerequisite refusal when no subagent tool exists
  const hNoSub = createHarness(false);
  const noSubDir = path.join(tmp, "no-sub");
  fs.mkdirSync(noSubDir);
  initRepo(noSubDir);
  process.exitCode = 0;
  await hNoSub.commands.get("setup-factory").handler("", makeCtx(noSubDir, hNoSub.entries));
  check(process.exitCode === 1 && !fs.existsSync(path.join(noSubDir, ".pi", "factory.json")), "setup refuses when no subagent extension is installed");
  process.exitCode = 0;

  // 3. Setup refuses missing git identity, succeeds with identity, and is idempotent
  const repo = path.join(tmp, "demo-app");
  fs.mkdirSync(repo);
  initRepo(repo, false);
  const oldGlobal = process.env.GIT_CONFIG_GLOBAL;
  const oldSystem = process.env.GIT_CONFIG_SYSTEM;
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_SYSTEM = "/dev/null";

  await h.commands.get("setup-factory").handler("", makeCtx(repo, h.entries));
  check(process.exitCode === 1 && !fs.existsSync(path.join(repo, ".pi", "factory.json")), "setup refuses fresh git repo without identity");
  process.exitCode = 0;

  runGit(repo, ["config", "user.name", "Test Dev"]);
  runGit(repo, ["config", "user.email", "test@example.com"]);
  fs.mkdirSync(path.join(repo, "scripts"));
  fs.writeFileSync(path.join(repo, "scripts", "prove.sh"), "#!/usr/bin/env bash\necho ok\n", { mode: 0o755 });

  await h.commands.get("setup-factory").handler("", makeCtx(repo, h.entries));
  const cfgPath = path.join(repo, ".pi", "factory.json");
  check(fs.existsSync(cfgPath), "setup creates .pi/factory.json");
  const cfg1Raw = fs.readFileSync(cfgPath, "utf8");
  const cfg1 = JSON.parse(cfg1Raw);
  check(cfg1.mode === "on", "fresh setup enables factory mode");
  check(cfg1.identity?.name === "Test Dev" && cfg1.identity?.email === "test@example.com", "setup records git identity");
  check(Array.isArray(cfg1.commitScopes) && cfg1.commitScopes.includes("demo-app"), `setup bootstraps repo scope (${cfg1.commitScopes})`);
  check(cfg1.check?.command?.includes("check-commits.sh"), "setup wires range check into scripts/prove.sh");
  check(runGit(repo, ["check-ignore", ".pi/factory/state.sqlite"]).status === 0, ".pi/ is excluded via .git/info/exclude");

  await h.commands.get("setup-factory").handler("", makeCtx(repo, h.entries));
  check(fs.readFileSync(cfgPath, "utf8") === cfg1Raw, "re-running /setup-factory is byte-identical idempotent");

  // 4. Mode injection & natural toggling (stop factory / start factory)
  const ctx = makeCtx(repo, h.entries);
  for (const fn of h.handlers.get("session_start") ?? []) fn({}, ctx);
  const sections = {};
  for (const fn of h.handlers.get("before_agent_start") ?? []) fn({ systemPromptOptions: { sections } });
  check(typeof sections.factory === "string" && sections.factory.includes("principles"), "before_agent_start injects head router pointing to principles/");

  for (const fn of h.handlers.get("input") ?? []) fn({ text: "stop factory", source: "user" }, ctx);
  check(JSON.parse(fs.readFileSync(cfgPath, "utf8")).mode === "off", '"stop factory" persists mode=off');
  for (const fn of h.handlers.get("before_agent_start") ?? []) fn({ systemPromptOptions: { sections } });
  check(sections.factory === undefined, "before_agent_start removes factory section when off");

  for (const fn of h.handlers.get("input") ?? []) fn({ text: "start factory", source: "user" }, ctx);
  check(JSON.parse(fs.readFileSync(cfgPath, "utf8")).mode === "on", '"start factory" persists mode=on');

  const childPersistedCtx = {
    ...ctx,
    hasUI: false,
    sessionManager: {
      ...ctx.sessionManager,
      getHeader: () => ({ parentSession: "/tmp/parent.jsonl" }),
    },
  };
  const childSections = {};
  for (const fn of h.handlers.get("before_agent_start") ?? []) fn({ systemPromptOptions: { sections: childSections } }, childPersistedCtx);
  check(childSections.factory === undefined, "before_agent_start skips head.md injection in persisted subagent session");

  const childMemCtx = {
    ...ctx,
    hasUI: false,
    sessionManager: {
      ...ctx.sessionManager,
      getSessionName: () => "builder#a1b2c3d4",
    },
  };
  const childMemSections = {};
  for (const fn of h.handlers.get("before_agent_start") ?? []) fn({ systemPromptOptions: { sections: childMemSections } }, childMemCtx);
  check(childMemSections.factory === undefined, "before_agent_start skips head.md injection in in-memory subagent session");

  const forkedTuiCtx = {
    ...ctx,
    hasUI: true,
    sessionManager: {
      ...ctx.sessionManager,
      getHeader: () => ({ parentSession: "/tmp/parent.jsonl" }),
    },
  };
  const forkedTuiSections = {};
  for (const fn of h.handlers.get("before_agent_start") ?? []) fn({ systemPromptOptions: { sections: forkedTuiSections } }, forkedTuiCtx);
  check(typeof forkedTuiSections.factory === "string" && forkedTuiSections.factory.includes("principles"), "before_agent_start still injects head.md in forked TUI session");

  // 5. Commit guard + exact-SHA check + optional review + staleness
  fs.writeFileSync(path.join(repo, "README.md"), "# demo\n");
  runGit(repo, ["add", "README.md", "scripts/prove.sh"]);
  const badCommit = runGit(repo, ["commit", "-m", "wip bad message"]);
  check(badCommit.status !== 0, "commit-msg hook rejects WIP commit");

  const badScope = runGit(repo, ["commit", "-m", "feat(other): wrong scope"]);
  check(badScope.status !== 0, "commit-msg hook rejects undeclared scope");

  const goodCommit = runGit(repo, ["commit", "-m", "feat(demo-app): initial commit"]);
  check(goodCommit.status === 0, "commit-msg hook accepts valid conventional commit", goodCommit.stderr);
  const sha1 = runGit(repo, ["rev-parse", "HEAD"]).stdout.trim();

  // Status before check -> ready: false
  const st0 = await h.tools.get("commitStatus").execute("t1", {}, null, null, ctx);
  check(st0.details.ready === false && st0.content[0].text.includes("NOT RUN"), "commitStatus flags NOT RUN before check");

  // Dirty tracked tree fails fast without running check command; dryRun runs without stamping
  fs.writeFileSync(path.join(repo, "scripts", "prove.sh"), "#!/usr/bin/env bash\necho ran >> ran.log\necho ok\n", { mode: 0o755 });
  runGit(repo, ["add", "scripts/prove.sh"]);
  runGit(repo, ["commit", "-m", "chore(demo-app): log prove runs"]);
  const shaLog = runGit(repo, ["rev-parse", "HEAD"]).stdout.trim();

  fs.writeFileSync(path.join(repo, "README.md"), "# dirty\n");
  const chkDirty = await h.tools.get("runCheck").execute("t2", {}, null, null, ctx);
  check(chkDirty.details.ok === false && chkDirty.details.clean === false && chkDirty.details.refused === true, "runCheck fails fast on dirty tracked tree");
  check(!fs.existsSync(path.join(repo, "ran.log")), "dirty-tree runCheck does not execute check command");

  const chkDry = await h.tools.get("runCheck").execute("t2b", { dryRun: true }, null, null, ctx);
  check(chkDry.details.ok === true && chkDry.details.dryRun === true && fs.existsSync(path.join(repo, "ran.log")), "runCheck dryRun runs without stamping SQLite");
  fs.unlinkSync(path.join(repo, "ran.log"));

  // recordReview refuses dirty working tree by default
  const revDirty = await h.tools.get("recordReview").execute(
    "t2c",
    { commit: shaLog, standards: { ok: true, findings: "ok" }, spec: { ok: true, findings: "ok" } },
    null,
    null,
    ctx,
  );
  check(revDirty.details.ok === false && revDirty.details.refused === true, "recordReview refuses dirty working tree by default");

  // Untracked source file also marks tree dirty (while .pi/ stays excluded)
  runGit(repo, ["checkout", "--", "README.md"]);
  fs.writeFileSync(path.join(repo, "new_untracked.ts"), "export const x = 1;\n");
  const chkUntracked = await h.tools.get("runCheck").execute("t2d", {}, null, null, ctx);
  check(chkUntracked.details.ok === false && chkUntracked.details.refused === true, "untracked source file marks tree dirty");
  fs.unlinkSync(path.join(repo, "new_untracked.ts"));

  // Clean tree passes runCheck (restore pure exit-0 prove.sh)
  fs.writeFileSync(path.join(repo, "scripts", "prove.sh"), "#!/usr/bin/env bash\necho ok\n", { mode: 0o755 });
  runGit(repo, ["add", "scripts/prove.sh"]);
  runGit(repo, ["commit", "-m", "chore(demo-app): restore clean prove script"]);
  const shaClean = runGit(repo, ["rev-parse", "HEAD"]).stdout.trim();
  const chkOk = await h.tools.get("runCheck").execute("t3", {}, null, null, ctx);
  check(chkOk.details.ok === true && chkOk.details.sha === shaClean, "runCheck passes on clean tree and stamps exact SHA");

  // CRITICAL FLEXIBILITY RULE: commitStatus is ready WITHOUT requiring a reviewer
  const st1 = await h.tools.get("commitStatus").execute("t4", {}, null, null, ctx);
  check(st1.details.ready === true && st1.content[0].text.includes("none recorded (optional)"), "commitStatus is ready without forcing a reviewer");

  // allowDirty records a non-passing draft verdict (never stamps PASS)
  fs.writeFileSync(path.join(repo, "README.md"), "# draft\n");
  const revDraft = await h.tools.get("recordReview").execute(
    "t4b",
    { commit: shaClean, standards: { ok: true, findings: "ok" }, spec: { ok: true, findings: "ok" }, allowDirty: true },
    null,
    null,
    ctx,
  );
  check(revDraft.details.ok === false && revDraft.content[0].text.includes("tree=DIRTY"), "recordReview allowDirty stores non-passing draft verdict");
  runGit(repo, ["checkout", "--", "README.md"]);

  // Optional review validation & recording
  const revBad = await h.tools.get("recordReview").execute(
    "t5",
    { commit: shaClean, standards: { ok: true, findings: "   " }, spec: { ok: true, findings: "ok" } },
    null,
    null,
    ctx,
  );
  check(revBad.details.ok === false, "recordReview refuses empty findings");

  const revOk = await h.tools.get("recordReview").execute(
    "t6",
    {
      commit: shaClean,
      standards: { ok: true, findings: "clean: checked scripts/prove.sh:1" },
      spec: { ok: true, findings: "initial demo app complete" },
      verify: { ok: true, findings: "ran prove.sh exit 0" },
      reviewerSessionId: "rev-1",
    },
    null,
    null,
    ctx,
  );
  check(revOk.details.ok === true && revOk.details.sha === shaClean, "recordReview stamps passing two-axis review");
  const stVerified = await h.tools.get("commitStatus").execute("t6b", {}, null, null, ctx);
  check(stVerified.details.ready === true && stVerified.content[0].text.includes("verify=PASS"), "commitStatus displays verify=PASS on verified reviews");

  // New commit invalidates BOTH check and review (anti-staleness)
  fs.writeFileSync(path.join(repo, "README.md"), "# v2\n");
  runGit(repo, ["add", "README.md"]);
  runGit(repo, ["commit", "-m", "docs(docs): update readme"]);
  const sha2 = runGit(repo, ["rev-parse", "HEAD"]).stdout.trim();

  const stStale = await h.tools.get("commitStatus").execute("t7", {}, null, null, ctx);
  check(
    stStale.details.ready === false && stStale.content[0].text.includes("STALE") && stStale.content[0].text.includes(sha2.slice(0, 7)),
    "new commit marks earlier check and review STALE",
  );

  // Partial-axis review failure keeps ready: false even when check passes on sha2
  await h.tools.get("runCheck").execute("t8", {}, null, null, ctx);
  const stOlderPass = await h.tools.get("commitStatus").execute("t8b", {}, null, null, ctx);
  check(
    stOlderPass.details.ready === true && stOlderPass.content[0].text.includes("optional for HEAD"),
    "older PASS review (sha != HEAD) does not block ready when HEAD check passes",
  );

  const revFail = await h.tools.get("recordReview").execute(
    "t9",
    {
      commit: sha2,
      standards: { ok: false, findings: "README.md:1 missing usage note" },
      spec: { ok: true, findings: "matches request" },
    },
    null,
    null,
    ctx,
  );
  check(revFail.details.ok === false, "partial-axis failure stores ok=false");
  const stFail = await h.tools.get("commitStatus").execute("t10", {}, null, null, ctx);
  check(stFail.details.ready === false && stFail.content[0].text.includes("STANDARDS"), "commitStatus surfaces failing STANDARDS axis");

  fs.writeFileSync(path.join(repo, "README.md"), "# v3\n");
  runGit(repo, ["add", "README.md"]);
  runGit(repo, ["commit", "-m", "docs(docs): advance head to v3"]);
  await h.tools.get("runCheck").execute("t11", {}, null, null, ctx);
  const stAncestorFail = await h.tools.get("commitStatus").execute("t12", {}, null, null, ctx);
  check(
    stAncestorFail.details.ready === false && stAncestorFail.content[0].text.includes("ancestor"),
    "older FAIL review on HEAD ancestor still blocks ready",
  );

  const mainBranch = runGit(repo, ["branch", "--show-current"]).stdout.trim() || "master";
  runGit(repo, ["checkout", "-b", "abandoned", shaClean]);
  fs.writeFileSync(path.join(repo, "README.md"), "# abandoned\n");
  runGit(repo, ["add", "README.md"]);
  runGit(repo, ["commit", "-m", "docs(docs): abandoned branch commit"]);
  const shaAbandoned = runGit(repo, ["rev-parse", "HEAD"]).stdout.trim();
  await h.tools.get("recordReview").execute(
    "t13",
    {
      commit: shaAbandoned,
      standards: { ok: false, findings: "README.md:1 abandoned branch failure" },
      spec: { ok: true, findings: "matches request" },
    },
    null,
    null,
    ctx,
  );
  runGit(repo, ["checkout", mainBranch]);
  const stNonAncestorFail = await h.tools.get("commitStatus").execute("t14", {}, null, null, ctx);
  check(
    stNonAncestorFail.details.ready === true && stNonAncestorFail.content[0].text.includes("not on HEAD"),
    "older FAIL review on abandoned non-ancestor branch does not block ready",
  );

  if (oldGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = oldGlobal;
  if (oldSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM;
  else process.env.GIT_CONFIG_SYSTEM = oldSystem;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log("---");
console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? (origExitCode ?? 0) : 1;
