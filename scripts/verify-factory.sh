#!/usr/bin/env bash
# SPEC gate for the factory package. Rerunnable. Fails on first missing guarantee.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
pass=0
fail=0
skipped=0
ok() { pass=$((pass + 1)); echo "PASS: $1"; }
no() { fail=$((fail + 1)); echo "FAIL: $1"; }
skip() { skipped=$((skipped + 1)); echo "SKIP: $1 (NOT A PASS — unmeasured)"; }
has() { grep -qF "$2" "$1" 2>/dev/null; }

EXT="$ROOT/extensions/factory.ts"

[ -f "$ROOT/package.json" ] && ok "package.json exists" || no "package.json exists"
[ -f "$EXT" ] && ok "extensions/factory.ts exists" || no "extensions/factory.ts exists"

for f in agents/head.md agents/builder.md agents/reviewer.md skills/addressing-blockers/SKILL.md; do
  [ -f "$ROOT/$f" ] && ok "$f exists" || no "$f exists"
done
[ ! -f "$ROOT/agents/verifier.md" ] && ok "agents/verifier.md folded into agents/reviewer.md" || no "agents/verifier.md folded into agents/reviewer.md"

# Removed catalog skills must stay absent.
for f in skills/reuse-first skills/model-the-domain skills/diagnose-fix skills/prototype-variants skills/garden skills/build-the-lever skills/retro skills/maintain-factory; do
  [ ! -e "$ROOT/$f" ] && ok "$f is deleted" || no "$f is deleted"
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
! has "$EXT" 'task.dispatched' && ok "the task-level dispatch latch is gone" || no "the task-level dispatch latch is gone"
! has "$EXT" 'name: "launchAgent"' && ok "launchAgent fake-nesting wrapper is gone" || no "launchAgent fake-nesting wrapper is gone"
! has "$EXT" 'name: "recordApproval"' && ok "self-issued recordApproval is gone" || no "self-issued recordApproval is gone"
! has "$EXT" 'childLaunchFails' && ok "childLaunchFails latch is gone" || no "childLaunchFails latch is gone"
! has "$EXT" 'ROLE_SKILLS' && ok "ROLE_SKILLS table is gone" || no "ROLE_SKILLS table is gone"
! has "$EXT" 'subagentName' && ok "subagentName helper is gone" || no "subagentName helper is gone"
! has "$EXT" 'approvalReceipt' && ok "approvalReceipt ceremony is gone" || no "approvalReceipt ceremony is gone"
! has "$EXT" 'missingApprovals' && ok "missingApprovals ceremony is gone" || no "missingApprovals ceremony is gone"
has "$EXT" 'name: "recordReview"' && ok "cold review tool (recordReview) registered" || no "cold review tool (recordReview) registered"
has "$EXT" 'checkColdReview' && ok "cold review gate check present" || no "cold review gate check present"
DURABLE="$ROOT/extensions/durable"
DURABLE_INDEX="$DURABLE/index.ts"
DURABLE_STORE="$DURABLE/store.ts"
DURABLE_DEFS="$DURABLE/definitions.ts"
PROBE="$ROOT/scripts/durable-probe.mjs"

for f in extensions/durable/index.ts extensions/durable/store.ts extensions/durable/definitions.ts; do
  [ -f "$ROOT/$f" ] && ok "$f exists" || no "$f exists"
done
[ -f "$PROBE" ] && ok "the second-process store probe exists" || no "the second-process store probe exists"
has "$EXT" './durable/index.ts' && ok "the extension loads the durable store" || no "the extension loads the durable store"
has "$DURABLE_STORE" 'factory.sqlite' && ok "the store is one sqlite file per scope" || no "the store is one sqlite file per scope"
has "$DURABLE_STORE" 'Harness.open' && ok "the harness opens in-process" || no "the harness opens in-process"
has "$DURABLE_STORE" 'harness.resume()' && ok "the harness resumes crash-cut tasks" || no "the harness resumes crash-cut tasks"
has "$DURABLE_STORE" 'closeStores' && ok "the harness closes with the session" || no "the harness closes with the session"
has "$DURABLE_STORE" 'createModels()' && ok "models are providerless, with no generation path" || no "models are providerless, with no generation path"
has "$DURABLE_STORE" 'never falls back to JSON task files' && ok "missing pi-durable fails closed with an install line" || no "missing pi-durable fails closed with an install line"
has "$EXT" 'session_shutdown' && ok "session shutdown closes the durable store" || no "session shutdown closes the durable store"
has "$DURABLE_DEFS" 'defineDoc' && ok "the ledger is a typed document" || no "the ledger is a typed document"
has "$DURABLE_DEFS" 'defineTask' && ok "each factory task owns a durable task" || no "each factory task owns a durable task"
! has "$DURABLE_DEFS" 'factory.role' && ok "the factory.role session state machine is gone" || no "the factory.role session state machine is gone"
! has "$DURABLE_DEFS" 'factory.role.settle' && ok "the role session settle signal is gone" || no "the role session settle signal is gone"
! has "$DURABLE_DEFS" 'dispatched' && ok "the durable definitions carry no dispatch array" || no "the durable definitions carry no dispatch array"
has "$DURABLE_STORE" 'tasks: [definitions.task]' && ok "only factory.task is registered in the durable store" || no "only factory.task is registered in the durable store"
has "$DURABLE_DEFS" 'LaneState = "live" | "dead" | "removed"' && ok "the lane record has exactly live, dead, and removed states" || no "the lane record has exactly live, dead, and removed states"
has "$DURABLE_DEFS" 'lane: LedgerLane | null' && ok "the task carries one authoritative lane record" || no "the task carries one authoritative lane record"
has "$DURABLE_DEFS" 'baseBranch: string | null' && ok "the task carries its base branch" || no "the task carries its base branch"
has "$DURABLE_DEFS" 'authorSessionId: string | null' && ok "the task carries its author session id" || no "the task carries its author session id"
has "$DURABLE_DEFS" 'reviewerSessionId: string' && ok "the cold review verdict carries its reviewer session id" || no "the cold review verdict carries its reviewer session id"
! has "$DURABLE_DEFS" 'worktreePath' && ok "the lane record replaces the bare worktree path" || no "the lane record replaces the bare worktree path"
! has "$EXT" 'worktreePath' && ok "no tool reads a bare worktree path" || no "no tool reads a bare worktree path"
has "$EXT" 'lane-dead' && ok "a dead lane is recorded" || no "a dead lane is recorded"
has "$EXT" 'lane-resumed' && ok "a resumed lane is recorded" || no "a resumed lane is recorded"
has "$EXT" 'probeLane' && ok "the lane is diagnosed before it is trusted" || no "the lane is diagnosed before it is trusted"
has "$EXT" 'readBranchTip' && ok "cleanup recovers a dead lane's branch tip" || no "cleanup recovers a dead lane's branch tip"
has "$DURABLE_INDEX" 'delete legacy.dispatched' && ok "the old dispatch latch is deleted on read" || no "the old dispatch latch is deleted on read"
has "$EXT" 'resume failed at' && ok "a failed lane add is recorded with its output" || no "a failed lane add is recorded with its output"
has "$EXT" 'checked out at' && ok "a branch checked out elsewhere is named and refused" || no "a branch checked out elsewhere is named and refused"
has "$EXT" 'different repository' && ok "a foreign worktree is named as a different repository" || no "a foreign worktree is named as a different repository"
has "$EXT" 'Nothing was deleted or repaired' && ok "a dead lane is refused, never auto-repaired" || no "a dead lane is refused, never auto-repaired"
has "$EXT" 'recordedBase' && ok "only a live lane pins the task's base" || no "only a live lane pins the task's base"
has "$DURABLE_DEFS" 'factory.ledger' && ok "the ledger document kind is named" || no "the ledger document kind is named"
has "$DURABLE_INDEX" 'root.commit' && ok "each ledger change is one atomic commit" || no "each ledger change is one atomic commit"
has "$DURABLE_INDEX" 'doc.events.push' && ok "the ledger carries the task event list" || no "the ledger carries the task event list"
has "$DURABLE_INDEX" 'tx.signal' && ok "a settled factory task settles its durable task" || no "a settled factory task settles its durable task"
has "$ROOT/package.json" '"@earendil-works/pi-durable": "1.6.0"' && ok "pi-durable 1.6.0 is a declared dependency" || no "pi-durable 1.6.0 is a declared dependency"
! has "$EXT" 'taskJsonPath' && ok "the per-task JSON path is gone" || no "the per-task JSON path is gone"
! has "$EXT" 'getOrCreateTask' && ok "the in-memory task factory is gone" || no "the in-memory task factory is gone"
! has "$EXT" 'appendTaskLog' && ok "the markdown task log writer is gone" || no "the markdown task log writer is gone"
! has "$EXT" 'readTaskLogTail' && ok "the markdown task log reader is gone" || no "the markdown task log reader is gone"
! has "$EXT" 'loadTasks' && ok "no tool loads the JSON task tree" || no "no tool loads the JSON task tree"
! has "$EXT" 'saveTask' && ok "no tool saves a JSON task file" || no "no tool saves a JSON task file"
! has "$EXT" 'TASKS_REL' && ok "no JSON task tree constant remains" || no "no JSON task tree constant remains"
has "$EXT" 'task-zero.md' && ok "task zero travels through a file" || no "task zero travels through a file"
has "$EXT" 'persistedMode' && ok "mode persists per directory, not per session" || no "mode persists per directory, not per session"
has "$EXT" 'commitOnBase' && ok "mergeTask verifies the commit reached the base branch" || no "mergeTask verifies the commit reached the base branch"
has "$EXT" 'async function resolveCommit' && ok "setStatus and recordReview resolve commits against this repo" || no "setStatus and recordReview resolve commits against this repo"
has "$EXT" 'planExists(scopeDir, taskId)' && ok "the plan gate is per task, not per repo" || no "the plan gate is per task, not per repo"
has "$ROOT/agents/planner.md" '.pi/factory/plan/<taskId>.md' && ok "planner is told the exact plan path" || no "planner is told the exact plan path"

for f in skills/create-verification/SKILL.md; do
  [ -f "$ROOT/$f" ] && ok "$f exists" || no "$f exists"
done

has "$ROOT/agents/builder.md" 'Run and observe' && ok "builder run notes present" || no "builder run notes present"

for f in agents/head.md agents/builder.md agents/reviewer.md; do
  has "$ROOT/$f" 'path:line' && ok "$f small-context pointer" || no "$f small-context pointer"
done

has "$ROOT/agents/head.md" 'agent="delegate"' && ok "head documents direct native subagent dispatch" || no "head documents direct native subagent dispatch"

for s in Launch Doctor Drive Evidence Cleanup; do
  has "$ROOT/skills/create-verification/SKILL.md" "$s" && ok "create-verification covers $s" || no "create-verification covers $s"
done
has "$ROOT/skills/create-verification/SKILL.md" 'parent of `SKILL.md`' && ok "create-verification resolves skill-relative paths against the skill directory" || no "create-verification resolves skill-relative paths against the skill directory"
has "$ROOT/agents/head.md" 'parent of `SKILL.md`' && ok "head documents skill-directory path resolution for cold reviewers" || no "head documents skill-directory path resolution for cold reviewers"

has "$ROOT/agents/reviewer.md" 'named shapes' && ok "reviewer shape check present" || no "reviewer shape check present"
has "$ROOT/agents/reviewer.md" 'parent of `SKILL.md`' && ok "reviewer resolves verification skill-relative paths against the skill directory" || no "reviewer resolves verification skill-relative paths against the skill directory"
has "$ROOT/agents/reviewer.md" 'Two-axis' && ok "reviewer two-axis present" || no "reviewer two-axis present"
has "$ROOT/agents/reviewer.md" '### STANDARDS' && ok "reviewer brief requires a separate STANDARDS section" || no "reviewer brief requires a separate STANDARDS section"
has "$ROOT/agents/reviewer.md" '### SPEC' && ok "reviewer brief requires a separate SPEC section" || no "reviewer brief requires a separate SPEC section"
has "$ROOT/agents/reviewer.md" 'file:line' && ok "reviewer Standards findings cite file:line" || no "reviewer Standards findings cite file:line"
has "$ROOT/agents/reviewer.md" 'Cite the requirement' && ok "reviewer Spec findings cite the requirement" || no "reviewer Spec findings cite the requirement"
has "$ROOT/agents/reviewer.md" 'VERDICT:' && ok "reviewer brief asks for a structured VERDICT instead of calling recordReview" || no "reviewer brief asks for a structured VERDICT instead of calling recordReview"
has "$ROOT/agents/reviewer.md" 'STANDARDS: PASS | FAIL' && ok "reviewer VERDICT block carries a per-axis Standards verdict" || no "reviewer VERDICT block carries a per-axis Standards verdict"
has "$ROOT/agents/reviewer.md" 'SPEC: PASS | FAIL' && ok "reviewer VERDICT block carries a per-axis Spec verdict" || no "reviewer VERDICT block carries a per-axis Spec verdict"
! grep -qE 'with `recordReview\(' "$ROOT/agents/reviewer.md" && ok "reviewer brief does not instruct delegate to call recordReview" || no "reviewer brief does not instruct delegate to call recordReview"
has "$ROOT/agents/head.md" 'details.runId' && ok "head brief records reviewer verdict using child dispatch id" || no "head brief records reviewer verdict using child dispatch id"
has "$ROOT/agents/head.md" 'standards.ok && spec.ok' && ok "head passes both axis verdicts to recordReview" || no "head passes both axis verdicts to recordReview"
has "$ROOT/agents/head.md" 'Never approve on a single combined' && ok "head brief forbids single combined approval" || no "head brief forbids single combined approval"
has "$DURABLE_DEFS" 'standards?: ReviewAxis' && ok "LedgerReview carries the standards axis" || no "LedgerReview carries the standards axis"
has "$DURABLE_DEFS" 'spec?: ReviewAxis' && ok "LedgerReview carries the spec axis" || no "LedgerReview carries the spec axis"
has "$EXT" 'single combined approval is not enough' && ok "recordReview refuses a combined approval without both axes" || no "recordReview refuses a combined approval without both axes"
has "$EXT" 'standards.ok && spec.ok' && ok "recordReview derives approval from both axes" || no "recordReview derives approval from both axes"
has "$EXT" 'lacks separate Standards and Spec axis verdicts' && ok "checkColdReview refuses a review without both axes" || no "checkColdReview refuses a review without both axes"
has "$EXT" 'failed cold review on' && ok "checkColdReview names the failing axis" || no "checkColdReview names the failing axis"
has "$ROOT/agents/head.md" 'never pass `--delete-branch`' && ok "head brief forbids --delete-branch before cleanupTask" || no "head brief forbids --delete-branch before cleanupTask"
has "$ROOT/skills/verify-factory/SKILL.md" 'never pass `--delete-branch`' && ok "verify-factory cleanup section forbids --delete-branch before cleanupTask" || no "verify-factory cleanup section forbids --delete-branch before cleanupTask"
has "$ROOT/agents/head.md" 'one short question' && ok "head clarify-if-unclear present" || no "head clarify-if-unclear present"

[ -f "$ROOT/agents/planner.md" ] && ok "agents/planner.md exists" || no "agents/planner.md exists"
[ -f "$ROOT/agents/docs-updater.md" ] && ok "agents/docs-updater.md exists" || no "agents/docs-updater.md exists"
has "$EXT" 'proposeFlow' && ok "setup proposes a flow" || no "setup proposes a flow"
has "$EXT" 'inspectRepo' && ok "setup inspects the repo" || no "setup inspects the repo"
has "$EXT" 'flow: { roles, optional' && ok "agreed flow is recorded" || no "agreed flow is recorded"
has "$ROOT/agents/head.md" 'planner' && ok "head planner trigger present" || no "head planner trigger present"
has "$DURABLE_INDEX" 'eventTail' && ok "pause/resume tail renders from the ledger events" || no "pause/resume tail renders from the ledger events"
has "$DURABLE_INDEX" 'taskEventCount' && ok "the event bookmark is counted from the ledger" || no "the event bookmark is counted from the ledger"

has "$ROOT/agents/head.md" 'one-way door' && ok "head one-way-door pause present" || no "head one-way-door pause present"
[ ! -e "$ROOT/agents/evaluator.md" ] && ok "agents/evaluator.md is deleted" || no "agents/evaluator.md is deleted"
[ ! -e "$ROOT/scripts/verify.sh" ] && ok "scripts/verify.sh alias is deleted" || no "scripts/verify.sh alias is deleted"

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
has "$ROOT/skills/commit-protocol/SKILL.md" '~/.agents/skills/standard-commit/SKILL.md' && ok "protocol references the standard-commit source" || no "protocol references the standard-commit source"
has "$ROOT/skills/commit-protocol/SKILL.md" 'install-hooks.sh' && ok "protocol documents the hook installer" || no "protocol documents the hook installer"
has "$ROOT/skills/commit-protocol/SKILL.md" 'Catalog isolation' && ok "protocol states the honest limit" || no "protocol states the honest limit"
! has "$ROOT/package.json" 'commit-protocol' && ok "protocol skill is not registered in pi.skills" || no "protocol skill is not registered in pi.skills"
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

VERIFY_SKILL="$ROOT/skills/verify-factory/SKILL.md"
DOCTOR_SCRIPT="$ROOT/skills/verify-factory/scripts/doctor.sh"
[ -f "$VERIFY_SKILL" ] && ok "tracked verification skill exists (skills/verify-factory/SKILL.md)" || no "tracked verification skill exists (skills/verify-factory/SKILL.md)"
[ -f "$DOCTOR_SCRIPT" ] && ok "verification doctor script exists" || no "verification doctor script exists"
! has "$ROOT/package.json" 'verify-factory' && ok "verify-factory skill is not registered in pi.skills" || no "verify-factory skill is not registered in pi.skills"

# Honest SKIP audit — every SKIP path below increments `$skipped` and prints `SKIP: ... (NOT A PASS — unmeasured)`
# so skipped checks are never counted in `$pass` and are visibly distinct from passes in both per-line
# output and the summary tail (`$pass passed, $fail failed, $skipped skipped`). What each SKIP can
# and cannot hide:
#   S1 (hook wiring check, clean clone):
#      Condition: WORKSPACE_CONFIGURED=0 (no .pi/factory.json within 6 ancestors) AND core.hooksPath unset.
#      CAN hide: an unhooked clone or a repo whose .pi/factory.json was deleted/moved >6 levels up.
#      CANNOT hide: a misconfigured core.hooksPath once set (still fails), or commit-guard --hooks logic
#      (covered in behavioral tool gate).
#   S2 (pre-merge range check, clean clone):
#      Condition: WORKSPACE_CONFIGURED=0.
#      CAN hide: non-protocol commits on BASE..HEAD when .pi/factory.json is absent (e.g. clean CI clone).
#      CANNOT hide: commit-guard --range logic (covered in behavioral tool gate).
#   S3 (pre-merge range check, no base branch):
#      Condition: WORKSPACE_CONFIGURED=1, valid git repo with HEAD commit, none of origin/HEAD,
#      origin/main, origin/master, main, master resolves.
#      CAN hide: non-protocol commits on repos using a non-standard default branch without origin/HEAD,
#      or shallow clones without fetched base refs.
#      CANNOT hide: hook wiring failures (checked separately) or repos with any of the 5 standard bases.
#   S4 (pre-merge range check, unborn HEAD):
#      Condition: WORKSPACE_CONFIGURED=1, valid git repo (`rev-parse --git-dir` succeeds), no HEAD commit.
#      (Non-git / corrupt `.git` now FAILS instead of skipping.)
#      CAN hide: nothing about commits (there are none); could hide a corrupt symbolic HEAD if commits
#      were expected.
#      CANNOT hide: hook wiring failures or any commit once HEAD exists.
#   S5 (enclosing pre-merge range check, no base branch / unborn HEAD):
#      Condition: nested inside an enclosing git repo whose base is unresolvable or whose HEAD is unborn.
#      CAN hide: bypassed commits in the enclosing repo under the same conditions as S3/S4.
#      CANNOT hide: enclosing hook wiring failures (checked separately before range).
#   S6 (printed example check, clean clone):
#      Condition: WORKSPACE_CONFIGURED=0.
#      CAN hide: live checkout identity/.pi/factory.json mismatches when no config exists.
#      CANNOT hide: --example regressions in general (covered in behavioral tool gate).
#   S7 (behavioral tool gate SKIPs echoed from verify-tools.mjs, e.g. pi-subagents absent):
#      Condition: optional host plugin absent or unresolvable in PI_CODING_AGENT_DIR.
#      CAN hide: compatibility drift in an absent/uninstalled host plugin.
#      CANNOT hide: factory's own prompt/doc/tool contract checks (all still run).
#
# Detect whether this checkout (or an ancestor within the commit guard's 6-level walk) is a
# configured factory workspace (.pi/factory.json). A clean standalone clone has no .pi/factory.json
# and no core.hooksPath yet, so workspace-specific hook/identity checks skip honestly there while
# remaining strict in any configured workspace.
has_factory_config() {
  local dir="$1"
  local depth=0
  while [ "$depth" -le 6 ]; do
    if [ -f "$dir/.pi/factory.json" ]; then
      return 0
    fi
    local parent
    parent="$(dirname "$dir")"
    [ "$parent" = "$dir" ] && break
    dir="$parent"
    depth=$((depth + 1))
  done
  return 1
}

if command -v node >/dev/null 2>&1; then
  WORKSPACE_CONFIGURED=0
  if has_factory_config "$ROOT"; then
    WORKSPACE_CONFIGURED=1
  fi
  if [ "$WORKSPACE_CONFIGURED" -eq 1 ]; then
    if node "$GUARD" --hooks >/tmp/factory-hooks.log 2>&1; then
      ok "hook wiring check ($(cat /tmp/factory-hooks.log))"
    else
      no "hook wiring check ($(cat /tmp/factory-hooks.log))"
    fi
  else
    HOOKS_PATH="$(git -C "$ROOT" config core.hooksPath 2>/dev/null || echo "")"
    if [ -n "$HOOKS_PATH" ]; then
      if node "$GUARD" --hooks >/tmp/factory-hooks.log 2>&1; then
        ok "hook wiring check ($(cat /tmp/factory-hooks.log))"
      else
        no "hook wiring check ($(cat /tmp/factory-hooks.log))"
      fi
    else
      skip "hook wiring check: clean clone with no .pi/factory.json and no core.hooksPath (run scripts/install-hooks.sh or /setup-factory to enable)"
    fi
  fi
  BASE="$(git -C "$ROOT" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || echo "")"
  if [ -z "$BASE" ] || ! git -C "$ROOT" rev-parse --verify --quiet "$BASE^{commit}" >/dev/null 2>&1; then
    if git -C "$ROOT" rev-parse --verify --quiet "origin/main^{commit}" >/dev/null 2>&1; then BASE="origin/main";
    elif git -C "$ROOT" rev-parse --verify --quiet "origin/master^{commit}" >/dev/null 2>&1; then BASE="origin/master";
    elif git -C "$ROOT" rev-parse --verify --quiet "main^{commit}" >/dev/null 2>&1; then BASE="main";
    elif git -C "$ROOT" rev-parse --verify --quiet "master^{commit}" >/dev/null 2>&1; then BASE="master";
    else BASE=""; fi
  fi
  if [ "$WORKSPACE_CONFIGURED" -eq 0 ]; then
    skip "pre-merge range check: clean clone with no .pi/factory.json (run /setup-factory to record workspace identity)"
  elif ! git -C "$ROOT" rev-parse --git-dir >/dev/null 2>&1; then
    no "pre-merge range check: $ROOT is not a valid git repository"
  elif git -C "$ROOT" rev-parse --verify --quiet "HEAD^{commit}" >/dev/null 2>&1; then
    if [ -z "$BASE" ]; then
      skip "pre-merge range check: no base branch (origin/HEAD, origin/main, origin/master, main, master) to measure"
    elif node "$GUARD" --range "$BASE..HEAD" >/tmp/factory-range.log 2>&1; then
      ok "pre-merge range check ($(tail -n 1 /tmp/factory-range.log))"
    else
      no "pre-merge range check ($(tail -n 1 /tmp/factory-range.log))"
    fi
  else
    skip "pre-merge range check: repository has no commits (unborn HEAD)"
  fi
  # If this package is nested inside an enclosing git repository, range-check and hook-check
  # that enclosing repo too so a --no-verify bypass there cannot reach its base branch.
  # Skip silently for a standalone clone (same toplevel or none).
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
    if ! git -C "$ENCLOSING" rev-parse --git-dir >/dev/null 2>&1; then
      no "enclosing pre-merge range check: $ENCLOSING is not a valid git repository"
    elif git -C "$ENCLOSING" rev-parse --verify --quiet "HEAD^{commit}" >/dev/null 2>&1; then
      if [ -z "$EBASE" ]; then
        skip "enclosing pre-merge range check: no base branch (origin/HEAD, origin/main, origin/master, main, master) to measure"
      elif node "$GUARD" --range "$EBASE..HEAD" "$ENCLOSING" >/tmp/factory-enclosing-range.log 2>&1; then
        ok "enclosing pre-merge range check ($(tail -n 1 /tmp/factory-enclosing-range.log))"
      else
        no "enclosing pre-merge range check ($(head -n 1 /tmp/factory-enclosing-range.log))"
      fi
    else
      skip "enclosing pre-merge range check: repository has no commits (unborn HEAD)"
    fi
  fi
  if [ "$WORKSPACE_CONFIGURED" -eq 0 ]; then
    skip "the printed example passes the guard: clean clone with no .pi/factory.json (verified in behavioral tool gate)"
  else
    printf '%s\n' "$(node "$GUARD" --example)" >/tmp/factory-example-msg.txt
    if node "$GUARD" --message-file /tmp/factory-example-msg.txt >/tmp/factory-example.log 2>&1; then
      ok "the printed example passes the guard ($(cat /tmp/factory-example.log))"
    else
      no "the printed example passes the guard ($(cat /tmp/factory-example.log))"
    fi
  fi
else
  no "commit guard checks (node not found)"
fi

if command -v node >/dev/null 2>&1; then
  TOOLS_LOG="$(mktemp "${TMPDIR:-/tmp}/factory-tools-gate.XXXXXX.log")"
  if node "$ROOT/scripts/verify-tools.mjs" >"$TOOLS_LOG" 2>&1; then
    TOOL_SKIPS="$(grep -cE '^SKIP:' "$TOOLS_LOG" || true)"
    grep -E '^SKIP:' "$TOOLS_LOG" || true
    skipped=$((skipped + TOOL_SKIPS))
    ok "behavioral tool gate ($(tail -n 1 "$TOOLS_LOG"))"
  else
    TOOL_SKIPS="$(grep -cE '^SKIP:' "$TOOLS_LOG" || true)"
    grep -E '^SKIP:' "$TOOLS_LOG" || true
    skipped=$((skipped + TOOL_SKIPS))
    no "behavioral tool gate ($(tail -n 1 "$TOOLS_LOG"))"
  fi
  cp "$TOOLS_LOG" /tmp/factory-tools-gate.log 2>/dev/null || true
  rm -f "$TOOLS_LOG"
else
  no "behavioral tool gate (node not found)"
fi

echo "---"
if [ "$skipped" -gt 0 ]; then
  echo "$pass passed, $fail failed, $skipped skipped (NOT A FULL PASS)"
else
  echo "$pass passed, $fail failed"
fi
[ "$fail" -eq 0 ]
