#!/usr/bin/env bash
# Verification gate for the simplified zanish-factory Pi package.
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
STORE="$ROOT/extensions/store.ts"
GUARD="$ROOT/scripts/commit-guard.mjs"
HOOK="$ROOT/scripts/hooks/commit-msg"

for f in \
  package.json \
  README.md \
  extensions/factory.ts \
  extensions/store.ts \
  agents/head.md \
  agents/builder.md \
  agents/debugger.md \
  agents/reviewer.md \
  agents/planner.md \
  agents/docs-updater.md \
  principles/building.md \
  principles/reviewing.md \
  principles/debugging.md \
  principles/planning.md \
  principles/commit-protocol.md \
  skills/create-verification/SKILL.md \
  scripts/commit-guard.mjs \
  scripts/check-commits.sh \
  scripts/install-hooks.sh \
  scripts/hooks/commit-msg \
  scripts/verify-tools.mjs; do
  [ -f "$ROOT/$f" ] && ok "$f exists" || no "$f exists"
done

[ -x "$HOOK" ] && ok "commit-msg hook is executable" || no "commit-msg hook is executable"
[ -x "$ROOT/scripts/check-commits.sh" ] && ok "check-commits.sh is executable" || no "check-commits.sh is executable"
[ -x "$ROOT/scripts/install-hooks.sh" ] && ok "install-hooks.sh is executable" || no "install-hooks.sh is executable"

# Confirm removed fluff stays gone
for gone in extensions/durable scripts/durable-probe.mjs docs/durable.md skills/addressing-blockers skills/commit-protocol; do
  [ ! -e "$ROOT/$gone" ] && ok "$gone is removed" || no "$gone is removed"
done
! has "$ROOT/package.json" "pi-durable" && ok "pi-durable dependency removed" || no "pi-durable dependency removed"
! has "$ROOT/package.json" "commit-protocol" && ok "principles stay outside pi.skills" || no "principles stay outside pi.skills"
has "$STORE" 'node:sqlite' && ok "store uses built-in node:sqlite" || no "store uses built-in node:sqlite"

# Confirm core principles are baked in
has "$ROOT/principles/building.md" "No Comments" && ok "building principles enforce No Comments" || no "building principles enforce No Comments"
has "$ROOT/principles/building.md" "Reuse-First" && ok "building principles enforce Reuse-First" || no "building principles enforce Reuse-First"
has "$ROOT/principles/reviewing.md" "Axis 1 — Standards" && ok "reviewing principles enforce Standards axis" || no "reviewing principles enforce Standards axis"
has "$ROOT/principles/reviewing.md" "Axis 2 — Spec" && ok "reviewing principles enforce Spec axis" || no "reviewing principles enforce Spec axis"
has "$ROOT/principles/reviewing.md" "Mysterious Name" && ok "reviewing principles carry Fowler smell baseline" || no "reviewing principles carry Fowler smell baseline"

# Confirm extension registers only the 3 lean tools & 2 commands
has "$EXT" 'name: "runCheck"' && ok "runCheck tool registered" || no "runCheck tool registered"
has "$EXT" 'name: "recordReview"' && ok "recordReview tool registered" || no "recordReview tool registered"
has "$EXT" 'name: "commitStatus"' && ok "commitStatus tool registered" || no "commitStatus tool registered"
has "$EXT" 'registerCommand("factory"' && ok "/factory command registered" || no "/factory command registered"
has "$EXT" 'registerCommand("setup-factory"' && ok "/setup-factory command registered" || no "/setup-factory command registered"
! has "$EXT" 'name: "planVerdict"' && ok "planVerdict ceremony removed" || no "planVerdict ceremony removed"
! has "$EXT" 'name: "ensureWorktree"' && ok "ensureWorktree state machine removed" || no "ensureWorktree state machine removed"
! has "$EXT" 'name: "requestHuman"' && ok "requestHuman wrapper removed" || no "requestHuman wrapper removed"

if command -v node >/dev/null 2>&1; then
  TOOLS_LOG="$(mktemp "${TMPDIR:-/tmp}/factory-tools-gate.XXXXXX.log")"
  if node "$ROOT/scripts/verify-tools.mjs" >"$TOOLS_LOG" 2>&1; then
    ok "behavioral tool suite ($(tail -n 1 "$TOOLS_LOG"))"
  else
    cat "$TOOLS_LOG"
    no "behavioral tool suite ($(tail -n 1 "$TOOLS_LOG"))"
  fi
  rm -f "$TOOLS_LOG"
else
  no "behavioral tool suite (node not found)"
fi

echo "---"
if [ "$skipped" -gt 0 ]; then
  echo "$pass passed, $fail failed, $skipped skipped (NOT A FULL PASS)"
else
  echo "$pass passed, $fail failed"
fi
[ "$fail" -eq 0 ]
