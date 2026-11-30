#!/usr/bin/env node
// Regression check: when `pi-subagents` IS installed (pi.getAllTools() contains `subagent`)
// and `ctx.executeTool("subagent", ...)` fails with Pi's `Tool subagent not found` error
// (because `subagent` is registered with `exposure: "model-only"` and hidden from nested
// executeTool calls), `launchAgent` MUST emit a direct-launch handoff with the composed role
// brief and explicit skill value, and MUST NOT misreport `pi-subagents` as missing.
//
// Usage: node skills/verify-factory/scripts/check-model-only-handoff.mjs [package-root]
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
// Script lives at <pkg>/skills/verify-factory/scripts/check-model-only-handoff.mjs
const defaultPkg = path.resolve(here, "../../..");
const pkgRoot = path.resolve(process.argv[2] || defaultPkg);

const tmpPkg = fs.mkdtempSync(path.join(os.tmpdir(), "factory-handoff-chk-"));
const repo = fs.mkdtempSync(path.join(os.tmpdir(), "factory-handoff-repo-"));

try {
  fs.cpSync(path.join(pkgRoot, "extensions"), path.join(tmpPkg, "extensions"), { recursive: true });
  fs.cpSync(path.join(pkgRoot, "agents"), path.join(tmpPkg, "agents"), { recursive: true });
  fs.cpSync(path.join(pkgRoot, "scripts"), path.join(tmpPkg, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(tmpPkg, "skills", "commit-protocol"), { recursive: true });
  fs.copyFileSync(
    path.join(pkgRoot, "skills", "commit-protocol", "SKILL.md"),
    path.join(tmpPkg, "skills", "commit-protocol", "SKILL.md"),
  );
  fs.mkdirSync(path.join(tmpPkg, "node_modules", "@earendil-works"), { recursive: true });

  const piAgentDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
  const typeboxRoot = [
    ...String(process.env.FACTORY_HOST_MODULES || "").split(":"),
    path.join(pkgRoot, "node_modules"),
    path.join(piAgentDir, "npm", "node_modules"),
    path.join(os.homedir(), ".pi", "agent", "npm", "node_modules"),
  ].find((d) => d && fs.existsSync(path.join(d, "typebox")));
  if (!typeboxRoot) {
    throw new Error("cannot locate typebox in package or host module dirs");
  }
  fs.symlinkSync(path.join(typeboxRoot, "typebox"), path.join(tmpPkg, "node_modules", "typebox"), "dir");
  for (const name of ["pi-durable", "pi-ai", "chord", "pi-schema", "pi-telemetry", "pi-codemode"]) {
    const src = path.join(pkgRoot, "node_modules", "@earendil-works", name);
    if (!fs.existsSync(src)) {
      throw new Error(`missing @earendil-works/${name} under ${pkgRoot}/node_modules — run npm install`);
    }
    fs.symlinkSync(src, path.join(tmpPkg, "node_modules", "@earendil-works", name), "dir");
  }
  fs.writeFileSync(path.join(tmpPkg, "package.json"), '{"type":"module"}\n');

  const git = (args) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "Test User"]);
  git(["config", "user.email", "test@example.com"]);
  fs.mkdirSync(path.join(repo, ".pi", "skills", "verify-demo"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".pi", "skills", "verify-demo", "SKILL.md"), "# verify-demo\n");
  fs.writeFileSync(
    path.join(repo, ".pi", "factory.json"),
    JSON.stringify({
      scopeDir: repo,
      mode: "on",
      identity: { name: "Test User", email: "test@example.com" },
      commitScopes: ["demo"],
    }),
  );
  fs.writeFileSync(path.join(repo, "README.md"), "demo\n");
  git(["add", "README.md"]);
  git(["commit", "-q", "-m", "chore(demo): seed"]);

  const mod = await import(pathToFileURL(path.join(tmpPkg, "extensions", "factory.ts")).href);
  const tools = new Map();
  const pi = {
    registerTool: (t) => tools.set(t.name, t),
    registerCommand: () => {},
    on: () => {},
    sendMessage: () => {},
    getAllTools: () => [{ name: "bash" }, { name: "subagent" }],
  };
  mod.default(pi);

  const ctx = {
    cwd: repo,
    hasUI: false,
    tools: [{ name: "bash" }],
    ui: { notify: () => {} },
    executeTool: async (name, params) => {
      if (name === "subagent") {
        return {
          isError: true,
          result: { content: [{ type: "text", text: "Tool subagent not found" }] },
        };
      }
      if (name === "bash") {
        const r = spawnSync("bash", ["-c", params?.command || ""], { cwd: repo, encoding: "utf8" });
        const out = `${r.stdout || ""}${r.stderr || ""}`;
        return { isError: r.status !== 0, result: { content: [{ type: "text", text: out }] } };
      }
      return { isError: false, result: { content: [{ type: "text", text: "" }] } };
    },
  };

  await tools.get("planVerdict").execute("1", { taskId: "t1", size: "small", why: "probe" }, null, null, ctx);
  await tools.get("ensureWorktree").execute("2", { taskId: "t1" }, null, null, ctx);
  const res = await tools
    .get("launchAgent")
    .execute("3", { taskId: "t1", role: "builder", task: "do x" }, null, null, ctx);
  const text = (res.content || []).map((c) => c.text || "").join("\n");

  const expectedLane = path.join(repo, ".pi", "factory", "worktrees", "t1");
  const hasFalseMissing = /Missing prerequisite: the "subagent" tool is not installed/i.test(text);
  const hasHandoff = /directly with the subagent tool:/i.test(text);
  const hasSkill = /options=\{"skill":\["reuse-first"/.test(text);
  const hasCwd = text.includes(`cwd=${JSON.stringify(expectedLane)}`);
  const hasLaneBrief = text.includes(`Task lane: do all file work inside ${expectedLane}`);
  const hasCommitProtocol = /Commit protocol:.*skills\/commit-protocol\/SKILL\.md/.test(text);
  const hasRoleBrief = /# Builder\b/.test(text);

  if (hasFalseMissing || !hasHandoff || !hasSkill || !hasCwd || !hasLaneBrief || !hasCommitProtocol || !hasRoleBrief) {
    console.error("FAIL: launchAgent model-only handoff check failed");
    console.error("  hasFalseMissing:", hasFalseMissing);
    console.error("  hasHandoff:", hasHandoff);
    console.error("  hasSkill (pi-subagents 0.90 options.skill):", hasSkill);
    console.error("  hasCwd:", hasCwd);
    console.error("  hasLaneBrief:", hasLaneBrief);
    console.error("  hasCommitProtocol:", hasCommitProtocol);
    console.error("  hasRoleBrief:", hasRoleBrief);
    console.error("  output:", text.slice(0, 500));
    process.exit(1);
  }
  console.log("PASS: launchAgent returned direct-launch handoff with role brief, lane cwd, commit protocol & options.skill scoping");
} finally {
  fs.rmSync(tmpPkg, { recursive: true, force: true });
  fs.rmSync(repo, { recursive: true, force: true });
}
