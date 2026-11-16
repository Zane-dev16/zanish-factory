#!/usr/bin/env bash
# SPEC gate for the factory package. Rerunnable. Fails on first missing guarantee.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
pass=0
fail=0
ok() { pass=$((pass + 1)); echo "PASS: $1"; }
no() { fail=$((fail + 1)); echo "FAIL: $1"; }
skip() { echo "SKIP: $1"; }
has() { grep -qF "$2" "$1" 2>/dev/null; }

EXT="$ROOT/extensions/factory.ts"

[ -f "$ROOT/package.json" ] && ok "package.json exists" || no "package.json exists"
[ -f "$EXT" ] && ok "extensions/factory.ts exists" || no "extensions/factory.ts exists"

for f in agents/head.md agents/builder.md agents/verifier.md agents/reviewer.md skills/maintain-factory/SKILL.md skills/addressing-blockers/SKILL.md; do
  [ -f "$ROOT/$f" ] && ok "$f exists" || no "$f exists"
done

has "$EXT" 'registerCommand("factory"' && ok "/factory registered" || no "/factory registered"
has "$EXT" 'before_agent_start' && ok "mode injects via before_agent_start" || no "mode injects via before_agent_start"
has "$EXT" 'MODE_ENTRY' && ok "mode persists as a session entry" || no "mode persists as a session entry"
has "$EXT" 'session_start' && ok "mode restores on session start" || no "mode restores on session start"
has "$EXT" 'registerCommand("setup-factory"' && ok "/setup-factory registered" || no "/setup-factory registered"
has "$EXT" 'No factory found in this directory.' && ok "/factory no-config string" || no "/factory no-config string"
has "$EXT" 'Run /setup-factory to create one.' && ok "no-config points at /setup-factory" || no "no-config points at /setup-factory"
has "$EXT" 'factory.json' && ok "/setup-factory creates config" || no "/setup-factory creates config"
has "$EXT" 'canMerge' && ok "merge-gate logic present" || no "merge-gate logic present"
has "$EXT" 'cleanupTask' && ok "cleanup present" || no "cleanup present"

has "$EXT" 'name: "planVerdict"' && ok "planVerdict tool registered" || no "planVerdict tool registered"
has "$EXT" 'task.dispatched' && ok "dispatch latch present" || no "dispatch latch present"
has "$EXT" '"reviewer" | "verifier" | "docs-updater"' && ok "docs-updater joins the approval roles" || no "docs-updater joins the approval roles"
has "$EXT" '${safeTaskId(taskId)}.json' && ok "task state persists per task as JSON" || no "task state persists per task as JSON"
has "$EXT" 'task-zero.md' && ok "task zero travels through a file" || no "task zero travels through a file"
has "$EXT" 'persistedMode' && ok "mode persists per directory, not per session" || no "mode persists per directory, not per session"
has "$EXT" 'commitOnBase' && ok "mergeTask verifies the commit reached the base branch" || no "mergeTask verifies the commit reached the base branch"
has "$EXT" 'async function commitExists' && ok "setStatus checks the commit exists in this repo" || no "setStatus checks the commit exists in this repo"
has "$EXT" 'planExists(state.scopeDir, taskId)' && ok "the plan gate is per task, not per repo" || no "the plan gate is per task, not per repo"
has "$ROOT/agents/planner.md" '.pi/factory/plan/<taskId>.md' && ok "planner is told the exact plan path" || no "planner is told the exact plan path"

for f in skills/reuse-first/SKILL.md skills/create-verification/SKILL.md; do
  [ -f "$ROOT/$f" ] && ok "$f exists" || no "$f exists"
done

has "$ROOT/agents/builder.md" 'Run and observe' && ok "builder run notes present" || no "builder run notes present"
has "$ROOT/agents/builder.md" 'reuse-first' && ok "builder reuse-first pointer present" || no "builder reuse-first pointer present"

for f in agents/head.md agents/builder.md agents/verifier.md agents/reviewer.md; do
  has "$ROOT/$f" 'path:line' && ok "$f small-context pointer" || no "$f small-context pointer"
done

has "$ROOT/agents/head.md" 'launchAgent' && ok "head notes any-role launchAgent" || no "head notes any-role launchAgent"

for s in Launch Doctor Drive Evidence Cleanup; do
  has "$ROOT/skills/create-verification/SKILL.md" "$s" && ok "create-verification covers $s" || no "create-verification covers $s"
done

for f in skills/diagnose-fix/SKILL.md skills/model-the-domain/SKILL.md; do
  [ -f "$ROOT/$f" ] && ok "$f exists" || no "$f exists"
done

has "$ROOT/agents/builder.md" 'model-the-domain' && ok "builder shape-first pointer present" || no "builder shape-first pointer present"
has "$ROOT/agents/builder.md" 'prototype-variants' && ok "builder prototype-variants pointer present" || no "builder prototype-variants pointer present"
has "$ROOT/agents/reviewer.md" 'named shape' && ok "reviewer shape check present" || no "reviewer shape check present"
has "$ROOT/agents/head.md" 'one short question' && ok "head clarify-if-unclear present" || no "head clarify-if-unclear present"

[ -f "$ROOT/agents/planner.md" ] && ok "agents/planner.md exists" || no "agents/planner.md exists"
[ -f "$ROOT/agents/docs-updater.md" ] && ok "agents/docs-updater.md exists" || no "agents/docs-updater.md exists"
has "$EXT" 'proposeFlow' && ok "setup proposes a flow" || no "setup proposes a flow"
has "$EXT" 'inspectRepo' && ok "setup inspects the repo" || no "setup inspects the repo"
has "$EXT" 'flow: { roles, optional' && ok "agreed flow is recorded" || no "agreed flow is recorded"
has "$ROOT/agents/head.md" 'planner' && ok "head planner trigger present" || no "head planner trigger present"
has "$EXT" 'appendTaskLog' && ok "pause/resume task log present" || no "pause/resume task log present"
has "$EXT" '.pi", "factory", "tasks"' && ok "task log path scoped" || no "task log path scoped"

for f in skills/garden/SKILL.md skills/retro/SKILL.md skills/prototype-variants/SKILL.md skills/build-the-lever/SKILL.md; do
  [ -f "$ROOT/$f" ] && ok "$f exists" || no "$f exists"
done

[ -f "$ROOT/agents/evaluator.md" ] && ok "agents/evaluator.md exists" || no "agents/evaluator.md exists"
has "$ROOT/agents/reviewer.md" 'Two-axis' && ok "reviewer two-axis present" || no "reviewer two-axis present"
has "$ROOT/agents/head.md" 'verifiersPerPR' && ok "head verifier dial present" || no "head verifier dial present"
has "$ROOT/agents/head.md" 'one-way door' && ok "head one-way-door pause present" || no "head one-way-door pause present"

has "$EXT" 'requestHuman' && ok "requestHuman tool present" || no "requestHuman tool present"
has "$EXT" 'doneForNow' && ok "doneForNow tool present" || no "doneForNow tool present"
has "$ROOT/skills/addressing-blockers/SKILL.md" 'requestHuman' && ok "blockers route through requestHuman" || no "blockers route through requestHuman"

GUARD="$ROOT/scripts/commit-guard.mjs"
HOOK="$ROOT/scripts/hooks/commit-msg"

[ -f "$GUARD" ] && ok "commit guard exists" || no "commit guard exists"
[ -f "$HOOK" ] && ok "tracked commit-msg hook exists" || no "tracked commit-msg hook exists"
[ -x "$HOOK" ] && ok "tracked commit-msg hook is executable" || no "tracked commit-msg hook is executable"
[ -f "$ROOT/scripts/install-hooks.sh" ] && ok "hook installer exists" || no "hook installer exists"
[ -f "$ROOT/scripts/check-commits.sh" ] && ok "pre-merge range script exists" || no "pre-merge range script exists"
[ -x "$ROOT/scripts/check-commits.sh" ] && ok "pre-merge range script is executable" || no "pre-merge range script is executable"
[ -f "$ROOT/skills/commit-protocol/SKILL.md" ] && ok "commit protocol doc exists" || no "commit protocol doc exists"
has "$ROOT/skills/commit-protocol/SKILL.md" '/root/.agents/skills/standard-commit/SKILL.md' && ok "protocol references the standard-commit source" || no "protocol references the standard-commit source"
has "$ROOT/skills/commit-protocol/SKILL.md" 'install-hooks.sh' && ok "protocol documents the hook installer" || no "protocol documents the hook installer"
has "$ROOT/skills/commit-protocol/SKILL.md" 'Catalog isolation' && ok "protocol states the honest limit" || no "protocol states the honest limit"
! has "$ROOT/package.json" 'commit-protocol' && ok "protocol skill is not registered in pi.skills" || no "protocol skill is not registered in pi.skills"
has "$EXT" 'ROLE_SKILLS' && ok "role skill table present" || no "role skill table present"
has "$EXT" 'skill: skillValue' && ok "launch passes an explicit skill value" || no "launch passes an explicit skill value"
has "$ROOT/agents/builder.md" 'commit-protocol' && ok "builder references the commit protocol" || no "builder references the commit protocol"
has "$ROOT/agents/head.md" 'commit-protocol' && ok "head references the commit protocol" || no "head references the commit protocol"
has "$ROOT/agents/head.md" 'Catalog isolation' && ok "head states the catalog isolation limit" || no "head states the catalog isolation limit"

has "$GUARD" '.pi/factory.json' && ok "guard resolves the recorded identity config" || no "guard resolves the recorded identity config"
has "$GUARD" 'commitScopes' && ok "guard reads the per-workspace commit scopes" || no "guard reads the per-workspace commit scopes"
has "$EXT" 'Factory already exists at' && ok "setup updates an existing factory in place" || no "setup updates an existing factory in place"
! has "$GUARD" 'ROLE_RE' && ok "guard has no role/bot blocklist" || no "guard has no role/bot blocklist"
has "$GUARD" 'recorded factory identity' && ok "guard compares against the recorded identity" || no "guard compares against the recorded identity"
has "$ROOT/scripts/verify-factory.sh" 'no base branch' && ok "an unresolvable base skips instead of passing" || no "an unresolvable base skips instead of passing"
has "$EXT" 'user.name' && ok "/setup-factory reads the repo identity from git config" || no "/setup-factory reads the repo identity from git config"

if command -v node >/dev/null 2>&1; then
  if node "$GUARD" --hooks >/tmp/factory-hooks.log 2>&1; then
    ok "hook wiring check ($(cat /tmp/factory-hooks.log))"
  else
    no "hook wiring check ($(cat /tmp/factory-hooks.log))"
  fi
  BASE="$(git -C "$ROOT" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || echo "")"
  if [ -z "$BASE" ] || ! git -C "$ROOT" rev-parse --verify --quiet "$BASE^{commit}" >/dev/null 2>&1; then
    if git -C "$ROOT" rev-parse --verify --quiet "origin/main^{commit}" >/dev/null 2>&1; then BASE="origin/main";
    elif git -C "$ROOT" rev-parse --verify --quiet "origin/master^{commit}" >/dev/null 2>&1; then BASE="origin/master";
    elif git -C "$ROOT" rev-parse --verify --quiet "main^{commit}" >/dev/null 2>&1; then BASE="main";
    elif git -C "$ROOT" rev-parse --verify --quiet "master^{commit}" >/dev/null 2>&1; then BASE="master";
    else BASE=""; fi
  fi
  if git -C "$ROOT" rev-parse --verify --quiet "HEAD^{commit}" >/dev/null 2>&1; then
    if [ -z "$BASE" ]; then
      skip "pre-merge range check: no base branch (origin/HEAD, origin/main, origin/master, main, master) to measure"
    elif node "$GUARD" --range "$BASE..HEAD" >/tmp/factory-range.log 2>&1; then
      ok "pre-merge range check ($(tail -n 1 /tmp/factory-range.log))"
    else
      no "pre-merge range check ($(tail -n 1 /tmp/factory-range.log))"
    fi
  else
    ok "pre-merge range check skipped: repository has no commits"
  fi
  # The factory's base branch is the enclosing repo (where gitlink bumps and docs commits
  # land), not the package repo. Range-check it too so a --no-verify bypass there cannot
  # reach the base branch. Skip silently for a standalone clone (same toplevel or none).
  ENCLOSING="$(git -C "$ROOT/.." rev-parse --show-toplevel 2>/dev/null || echo "")"
  if [ -n "$ENCLOSING" ] && [ "$ENCLOSING" != "$(git -C "$ROOT" rev-parse --show-toplevel 2>/dev/null || echo "")" ]; then
    if node "$GUARD" --hooks "$ENCLOSING" >/tmp/factory-enclosing-hooks.log 2>&1; then
      ok "enclosing hook wiring check ($(cat /tmp/factory-enclosing-hooks.log))"
    else
      no "enclosing hook wiring check ($(head -n 1 /tmp/factory-enclosing-hooks.log))"
    fi
    # Resolve the enclosing base independently: the package's base must not be reused.
    # With no remote, fall back to local main/master; when none resolves, the tail emits SKIP.
    EBASE="$(git -C "$ENCLOSING" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || echo "")"
    if [ -z "$EBASE" ] || ! git -C "$ENCLOSING" rev-parse --verify --quiet "$EBASE^{commit}" >/dev/null 2>&1; then
      if git -C "$ENCLOSING" rev-parse --verify --quiet "origin/main^{commit}" >/dev/null 2>&1; then EBASE="origin/main";
      elif git -C "$ENCLOSING" rev-parse --verify --quiet "origin/master^{commit}" >/dev/null 2>&1; then EBASE="origin/master";
      elif git -C "$ENCLOSING" rev-parse --verify --quiet "main^{commit}" >/dev/null 2>&1; then EBASE="main";
      elif git -C "$ENCLOSING" rev-parse --verify --quiet "master^{commit}" >/dev/null 2>&1; then EBASE="master";
      else EBASE=""; fi
    fi
    if git -C "$ENCLOSING" rev-parse --verify --quiet "HEAD^{commit}" >/dev/null 2>&1; then
      if [ -z "$EBASE" ]; then
        skip "enclosing pre-merge range check: no base branch (origin/HEAD, origin/main, origin/master, main, master) to measure"
      elif node "$GUARD" --range "$EBASE..HEAD" "$ENCLOSING" >/tmp/factory-enclosing-range.log 2>&1; then
        ok "enclosing pre-merge range check ($(tail -n 1 /tmp/factory-enclosing-range.log))"
      else
        no "enclosing pre-merge range check ($(head -n 1 /tmp/factory-enclosing-range.log))"
      fi
    else
      ok "enclosing pre-merge range check skipped: repository has no commits"
    fi
  fi
  printf '%s\n' "$(node "$GUARD" --example)" >/tmp/factory-example-msg.txt
  if node "$GUARD" --message-file /tmp/factory-example-msg.txt >/tmp/factory-example.log 2>&1; then
    ok "the printed example passes the guard ($(cat /tmp/factory-example.log))"
  else
    no "the printed example passes the guard ($(cat /tmp/factory-example.log))"
  fi
else
  no "commit guard checks (node not found)"
fi

if command -v node >/dev/null 2>&1; then
  if node "$ROOT/scripts/verify-tools.mjs" >/tmp/factory-tools-gate.log 2>&1; then
    ok "behavioral tool gate ($(tail -n 1 /tmp/factory-tools-gate.log))"
  else
    no "behavioral tool gate ($(tail -n 1 /tmp/factory-tools-gate.log))"
  fi
else
  no "behavioral tool gate (node not found)"
fi

echo "---"
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
