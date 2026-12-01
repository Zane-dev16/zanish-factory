#!/usr/bin/env node
// Factory commit guard: one validator behind the commit-msg hook and the pre-merge gate.
//
//   --message-file <path>   hook mode: validate the staged message against the recorded identity
//   --range <base..head>    gate mode: validate every commit in the range, identity included
//   --hooks [repo]          wiring mode: fail unless core.hooksPath is the tracked hooks dir
//   --example               print the valid example line (must itself pass the guard)
//
// Identity comes from the recorded factory config (the nearest .pi/factory.json at the repo
// toplevel or in an ancestor directory): the guard compares git config and every commit against
// that one recorded value, never a hardcoded name or email, never environment overrides. A
// missing config or identity fails closed with a repair line. If identity env vars are set, the
// guard rejects instead of honoring them. The scope set comes from the same config's
// commitScopes (per workspace), using the default set only when commitScopes is omitted; an
// unreadable config or malformed commitScopes fails closed rather than guessing a fallback set.
// The message expectations follow the standard-commit skill
// (~/.agents/skills/standard-commit/SKILL.md); this file encodes only the checks.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(HERE, "..");
const TRACKED_HOOKS = path.join(HERE, "hooks");

const EXAMPLE_SUMMARY = "enforce the commit protocol";
const TYPES = new Set(["feat", "fix", "docs", "style", "refactor", "perf", "test", "build", "ci", "chore", "revert"]);
const DEFAULT_SCOPES = ["factory", "docs", "agents", "skills"];
const SCOPE_GRAMMAR = /^[a-z-]+$/;
const EXAMPLE = `feat(factory): ${EXAMPLE_SUMMARY}`;
const CONFIG_REL = path.join(".pi", "factory.json");
const WALK_DEPTH = 6; // repo toplevel plus up to 6 ancestors; the nested package sits ~5 levels deep

/** @typedef {{ ok: boolean, reason: string }} Verdict */

/** @param {string} repo @param {string[]} args @returns {string} */
function git(repo, args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** @param {string} repo @param {string} key @returns {string} empty when unset */
function configValue(repo, key) {
  try {
    return git(repo, ["config", key]);
  } catch {
    return "";
  }
}

const IDENTITY_REPAIR = `add {"identity":{"name":"...","email":"..."}} to .pi/factory.json, or run /setup-factory in a new workspace`;
const SCOPES_REPAIR = `fix or remove "commitScopes" in .pi/factory.json (must be a non-empty array of [a-z-]+ strings), or run /setup-factory`;

/**
 * Resolve the allowed scope set for the repo: the nearest .pi/factory.json's top-level
 * commitScopes when present and valid (non-empty array of [a-z-]+ strings), or the default set
 * strictly when commitScopes is omitted (or no config exists in the walk). An unreadable config
 * or a declared but invalid commitScopes value fails closed with an error naming the config
 * path and repair action, rather than falling back to the default set or walking past a broken
 * config. The same bounded ancestor walk as recordedIdentity, so both read the same config file.
 * @param {string} repo @returns {{ scopes: string[], label: string } | { error: string }}
 */
function resolveScopes(repo) {
  const start = path.resolve(repo);
  let dir = start;
  for (let depth = 0; depth <= WALK_DEPTH; depth++) {
    const candidate = path.join(dir, CONFIG_REL);
    let config = null;
    try {
      config = JSON.parse(fs.readFileSync(candidate, "utf8"));
    } catch (e) {
      if (e.code !== "ENOENT") {
        return { error: `unreadable factory config at ${candidate}: ${e.message}; fix the JSON in ${candidate}, ${IDENTITY_REPAIR}` };
      }
    }
    if (config !== null) {
      if (typeof config !== "object" || Array.isArray(config)) {
        return { error: `unreadable factory config at ${candidate}: expected a JSON object; fix the JSON in ${candidate}, ${IDENTITY_REPAIR}` };
      }
      if (!Object.prototype.hasOwnProperty.call(config, "commitScopes") || config.commitScopes === undefined) {
        return { scopes: [...DEFAULT_SCOPES], label: "the default set" };
      }
      const raw = config.commitScopes;
      const valid =
        Array.isArray(raw) &&
        raw.length > 0 &&
        raw.every((s) => typeof s === "string" && SCOPE_GRAMMAR.test(s));
      if (valid) return { scopes: [...raw], label: `the workspace set declared in ${candidate}` };
      return { error: `invalid commitScopes in ${candidate}; ${SCOPES_REPAIR}` };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { scopes: [...DEFAULT_SCOPES], label: "the default set" };
}

/**
 * A valid example for the resolved set: the factory scope when declared, else the first
 * declared scope, so the printed example itself passes the guard in this workspace.
 * @param {string[]} scopes @returns {string}
 */
function exampleLine(scopes) {
  return `feat(${scopes.includes("factory") ? "factory" : scopes[0]}): ${EXAMPLE_SUMMARY}`;
}

/**
 * Resolve the recorded factory identity for the repo: the nearest .pi/factory.json at the repo
 * toplevel or in an ancestor directory. A bounded walk (WALK_DEPTH ancestors), no filesystem
 * scan. The repo path is resolved to an absolute directory first, so a relative argument walks
 * from the caller's cwd and every reported path is absolute. Missing config, unreadable
 * config, and an incomplete identity all fail closed.
 * @param {string} repo @returns {{ identity: {name: string, email: string}, configPath: string } | { error: string }}
 */
function recordedIdentity(repo) {
  const start = path.resolve(repo);
  let dir = start;
  for (let depth = 0; depth <= WALK_DEPTH; depth++) {
    const candidate = path.join(dir, CONFIG_REL);
    let config = null;
    try {
      config = JSON.parse(fs.readFileSync(candidate, "utf8"));
    } catch (e) {
      if (e.code !== "ENOENT") return { error: `unreadable factory config at ${candidate}: ${e.message}; ${IDENTITY_REPAIR}` };
    }
    if (config !== null) {
      const name = typeof config?.identity?.name === "string" ? config.identity.name.trim() : "";
      const email = typeof config?.identity?.email === "string" ? config.identity.email.trim() : "";
      if (!name || !email) return { error: `no factory identity in ${candidate}; ${IDENTITY_REPAIR}` };
      return { identity: { name, email }, configPath: candidate };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { error: `no factory identity in ${path.join(start, CONFIG_REL)}; ${IDENTITY_REPAIR}` };
}

/**
 * The one identity a commit may carry: the recorded factory identity, with the repo's git
 * config required to equal it exactly. Every other value is a plain mismatch.
 * @param {string} repo @returns {{ name: string, email: string, configPath: string }} throws on any gap
 */
function checkedIdentity(repo) {
  const recorded = recordedIdentity(repo);
  if (recorded.error) throw new Error(recorded.error);
  const name = configValue(repo, "user.name");
  const email = configValue(repo, "user.email");
  if (!name || !email) throw new Error(`git config user.name and user.email must both be set in ${repo}`);
  if (name !== recorded.identity.name || email !== recorded.identity.email)
    throw new Error(
      `git config identity ${name} <${email}> is not the recorded factory identity ${recorded.identity.name} <${recorded.identity.email}> from ${recorded.configPath}`,
    );
  return { ...recorded.identity, configPath: recorded.configPath };
}

/** @param {string} line @param {string[]} scopes @param {string} scopeLabel @returns {Verdict} */
function validateSubject(line, scopes, scopeLabel) {
  const subject = line.trim();
  if (!subject) return { ok: false, reason: "empty commit subject" };
  if (/^Merge /i.test(subject)) return { ok: true, reason: "" }; // git-generated merge subject
  if (/^Revert "/i.test(subject)) return { ok: true, reason: "" }; // git-generated revert subject
  if (/^(wip|fixup|squash)[!:]?/i.test(subject))
    return { ok: false, reason: `"${subject.slice(0, 60)}" carries a WIP/fixup/squash marker` };
  if (subject.length > 72) return { ok: false, reason: `subject is ${subject.length} chars, over the 72-char limit` };
  const m = subject.match(/^([a-z]+)(?:\(([a-z-]+)\))?(!)?: (.*)$/);
  if (!m) return { ok: false, reason: `"${subject.slice(0, 60)}" is not conventional: type(scope): summary` };
  const [, type, scope, , summary] = m;
  if (!TYPES.has(type)) return { ok: false, reason: `type "${type}" is outside the standard set: ${[...TYPES].join(", ")}` };
  if (!scope) return { ok: false, reason: "scope is required" };
  if (!scopes.includes(scope)) {
    const hint = scopeLabel === "the default set" ? " (set commitScopes in .pi/factory.json to define project scopes)" : "";
    return { ok: false, reason: `scope "${scope}" is outside ${scopeLabel}: ${scopes.join(", ")}${hint}` };
  }
  if (!summary) return { ok: false, reason: "summary is missing" };
  if (summary.endsWith(".")) return { ok: false, reason: "summary has a trailing period" };
  if (summary[0] !== summary[0].toLowerCase()) return { ok: false, reason: `summary must start lowercase: "${summary.slice(0, 60)}"` };
  return { ok: true, reason: "" };
}

/** @param {string} reason @param {string[]} [scopes] @returns {never} */
function reject(reason, scopes) {
  console.log(`FAIL: ${reason}`);
  if (Array.isArray(scopes) && scopes.length > 0) console.log(`Valid example: ${exampleLine(scopes)}`);
  process.exit(1);
}

/** @param {{name: string, email: string}} identity @returns {string | null} reason when env overrides the recorded identity, else null */
function envOverrideReason(identity) {
  // Git itself exports GIT_AUTHOR_* to hooks; an override is only when an env value disagrees
  // with the recorded identity. The recorded identity stays the single source of truth.
  const pairs = [
    ["GIT_AUTHOR_NAME", identity.name],
    ["GIT_COMMITTER_NAME", identity.name],
    ["GIT_AUTHOR_EMAIL", identity.email],
    ["GIT_COMMITTER_EMAIL", identity.email],
  ];
  const overrides = pairs.filter(([k, v]) => process.env[k] && process.env[k] !== v);
  if (!overrides.length) return null;
  return `identity env vars override git config (${overrides.map(([k]) => k).join(", ")}); identity must come from git config, never env overrides`;
}

/**
 * Hook mode: validate one commit message against this repo's configured identity.
 * @param {string} file
 * @returns {void} exits
 */
function checkMessageFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    reject(`cannot read message file ${file}: ${e.message}`, [...DEFAULT_SCOPES]);
  }
  let repo;
  try {
    repo = git(".", ["rev-parse", "--show-toplevel"]);
  } catch {
    reject("not inside a git repository", [...DEFAULT_SCOPES]);
  }
  let scopes;
  try {
    const resolved = resolveScopes(repo);
    if ("error" in resolved) reject(resolved.error);
    scopes = resolved;
  } catch (e) {
    reject(e.message);
  }
  let identity;
  try {
    identity = checkedIdentity(repo);
  } catch (e) {
    reject(e.message, scopes.scopes);
  }
  const envReason = envOverrideReason(identity);
  if (envReason) reject(envReason, scopes.scopes);
  const verdict = validateSubject(text.split(/\r?\n/, 1)[0], scopes.scopes, scopes.label);
  if (!verdict.ok) reject(verdict.reason, scopes.scopes);
  console.log("OK: commit message valid");
  process.exit(0);
}

/**
 * Gate mode: validate every commit in base..head. Merges skip the subject rule, never the
 * identity rule. An empty range is clean.
 * @param {string} range
 * @param {string} repo
 * @returns {void} exits
 */
function checkRange(range, repo) {
  let identity;
  try {
    identity = checkedIdentity(repo);
  } catch (e) {
    reject(e.message);
  }
  const scopes = resolveScopes(repo);
  if ("error" in scopes) reject(scopes.error);
  let shas;
  try {
    shas = git(repo, ["rev-list", "--reverse", range]).split(/\r?\n/).filter(Boolean);
  } catch (e) {
    reject(`cannot resolve range ${range}: ${e.message}`, scopes.scopes);
  }
  if (!shas.length) {
    console.log("range clean: no commits in range");
    process.exit(0);
  }
  for (const sha of shas) {
    const parents = git(repo, ["rev-list", "--parents", "-n", "1", sha]).split(/\s+/);
    const isMerge = parents.length > 2;
    const fields = git(repo, ["log", "-1", "--format=%an%x1f%ae%x1f%cn%x1f%ce%x1f%s", sha]).split("\x1f");
    const [an, ae, cn, ce, s] = fields;
    if (an !== identity.name || ae !== identity.email)
      reject(`${sha} author ${an} <${ae}> is not the recorded factory identity ${identity.name} <${identity.email}>`, scopes.scopes);
    if (cn !== identity.name || ce !== identity.email)
      reject(`${sha} committer ${cn} <${ce}> is not the recorded factory identity ${identity.name} <${identity.email}>`, scopes.scopes);
    if (isMerge) continue;
    const verdict = validateSubject(s, scopes.scopes, scopes.label);
    if (!verdict.ok) reject(`${sha}: ${verdict.reason}`, scopes.scopes);
  }
  console.log(`range clean: ${shas.length} commit(s) checked`);
  process.exit(0);
}

/**
 * Wiring mode: fail unless core.hooksPath carries this checkout's tracked commit-msg hook, the
 * hook is executable, and it runs this guard. The directory need not be this checkout's own
 * copy: core.hooksPath is one repo-global value shared by every worktree, so a lane's gate has
 * to accept the hooks wired from the repo's other checkout. Content equality is what proves the
 * installed hook is the tracked one; a path string only proves which directory it came from.
 * @param {string} repo
 * @returns {void} exits
 */
function checkHooks(repo) {
  const hooksPath = configValue(repo, "core.hooksPath");
  if (!hooksPath) reject(`core.hooksPath is not set in ${repo}; run scripts/install-hooks.sh`);
  const resolved = path.isAbsolute(hooksPath) ? path.resolve(hooksPath) : path.resolve(repo, hooksPath);
  const trackedHook = path.join(TRACKED_HOOKS, "commit-msg");
  if (!fs.existsSync(trackedHook)) reject(`tracked hook missing: ${trackedHook}`);
  const tracked = fs.readFileSync(trackedHook, "utf8");
  const hook = path.join(resolved, "commit-msg");
  if (!fs.existsSync(hook))
    reject(`core.hooksPath ${hooksPath} has no commit-msg hook (expected this package's tracked hook ${trackedHook}); run scripts/install-hooks.sh`);
  try {
    fs.accessSync(hook, fs.constants.X_OK);
  } catch {
    reject(`the installed commit-msg hook is not executable: ${hook}`);
  }
  if (fs.readFileSync(hook, "utf8") !== tracked)
    reject(`core.hooksPath ${hooksPath} does not carry this checkout's tracked commit-msg hook (${trackedHook}); run scripts/install-hooks.sh from this checkout`);
  if (!tracked.includes("commit-guard.mjs")) reject(`tracked hook does not run the guard: ${trackedHook}`);
  console.log(`hooks wired: ${repo} -> ${resolved}`);
  process.exit(0);
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--example") {
    console.log(EXAMPLE);
    process.exit(0);
  }
  if (args[0] === "--message-file" && args[1]) return checkMessageFile(args[1]);
  if (args[0] === "--range" && args[1]) return checkRange(args[1], args[2] || PKG);
  if (args[0] === "--hooks") return checkHooks(args[1] || PKG);
  console.error("usage: commit-guard.mjs --message-file <path> | --range <base..head> [repo] | --hooks [repo] | --example");
  process.exit(2);
}

main();
