#!/usr/bin/env bash
# SPEC gate for the factory package. Rerunnable. Fails on first missing guarantee.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
pass=0
fail=0
ok() { pass=$((pass + 1)); echo "PASS: $1"; }
no() { fail=$((fail + 1)); echo "FAIL: $1"; }
has() { grep -qF "$2" "$1" 2>/dev/null; }

EXT="$ROOT/extensions/factory.ts"

[ -f "$ROOT/package.json" ] && ok "package.json exists" || no "package.json exists"
[ -f "$EXT" ] && ok "extensions/factory.ts exists" || no "extensions/factory.ts exists"

for f in agents/head.md agents/builder.md agents/verifier.md agents/reviewer.md skills/maintain-factory/SKILL.md skills/addressing-blockers/SKILL.md; do
  [ -f "$ROOT/$f" ] && ok "$f exists" || no "$f exists"
done

has "$EXT" 'registerCommand("factory"' && ok "/factory registered" || no "/factory registered"
has "$EXT" 'registerCommand("setup-factory"' && ok "/setup-factory registered" || no "/setup-factory registered"
has "$EXT" 'No factory found in this directory.' && ok "/factory no-config string" || no "/factory no-config string"
has "$EXT" 'Run /setup-factory to create one.' && ok "no-config points at /setup-factory" || no "no-config points at /setup-factory"
has "$EXT" 'factory.json' && ok "/setup-factory creates config" || no "/setup-factory creates config"
has "$EXT" 'canMerge' && ok "merge-gate logic present" || no "merge-gate logic present"
has "$EXT" 'cleanupTask' && ok "cleanup present" || no "cleanup present"

echo "---"
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
