#!/usr/bin/env bash
# Read-only preflight: extension present, runtime/hooks status, gate green, no stray worktrees.
# Cwd-independent: resolves the factory package root from this script's location.
set -u
fail=0
HERE="$(cd "$(dirname "$0")" && pwd)"
PKG_ROOT="$(cd "$HERE/../../.." && pwd)"
EXT="$PKG_ROOT/extensions/factory.ts"
VERIFY="$PKG_ROOT/scripts/verify-factory.sh"
GUARD="$PKG_ROOT/scripts/commit-guard.mjs"

if command -v node >/dev/null 2>&1; then
  echo "ok: node $(node --version)"
else
  echo "FAIL: node not found"
  fail=1
fi

if [ -f "$EXT" ]; then
  echo "ok: extension $EXT exists"
else
  echo "FAIL: missing $EXT"
  fail=1
fi

if git -C "$PKG_ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "head: $(git -C "$PKG_ROOT" rev-parse --short HEAD 2>/dev/null || echo unborn) $(git -C "$PKG_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || echo detached)"
  HOOKS_PATH="$(git -C "$PKG_ROOT" config --get core.hooksPath 2>/dev/null || true)"
  echo "hooksPath: ${HOOKS_PATH:-unset}"
  if [ -n "$HOOKS_PATH" ] && command -v node >/dev/null 2>&1 && [ -f "$GUARD" ]; then
    node "$GUARD" --hooks "$PKG_ROOT" 2>&1 | head -n 1 || true
  fi
fi

if [ -f "$VERIFY" ]; then
  GATE_OUT="$(bash "$VERIFY" 2>&1)"
  GATE_RC=$?
  printf '%s\n' "$GATE_OUT" | grep -E '^(FAIL|XFAIL|SKIP):' || true
  printf '%s\n' "$GATE_OUT" | grep -vE '^(FAIL|XFAIL|SKIP):' | tail -n 5
  if [ "$GATE_RC" -eq 0 ]; then
    echo "ok: verify script passed"
  else
    echo "FAIL: verify script exited $GATE_RC"
    fail=1
  fi
else
  echo "FAIL: missing $VERIFY"
  fail=1
fi

echo "--- worktrees ---"
if git -C "$PKG_ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git -C "$PKG_ROOT" worktree list 2>&1 || { echo "FAIL: git worktree list"; fail=1; }
else
  echo "warn: $PKG_ROOT is not a git work tree; skipping worktree check"
fi

echo "--- fixture repo ---"
if command -v gh >/dev/null 2>&1 && gh auth status 2>&1; then
  echo "ok: gh authed"
  if gh repo view Zane-dev16/factory-verify-fixture --json visibility 2>&1; then
    echo "ok: fixture repo visible"
  else
    echo "warn: fixture repo unreachable (offline or no auth); skipping live check"
  fi
else
  echo "warn: gh unavailable or not authed; skipping live fixture check"
fi

exit "$fail"
