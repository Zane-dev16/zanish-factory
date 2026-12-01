#!/usr/bin/env bash
# Read-only preflight: extension present, runtime/hooks status, gate green, no stray worktrees.
# Cwd-independent: resolves the factory package root from this script's location.
# Usage: doctor.sh [--fixture <owner/repo> | <owner/repo>]
# Optional env: FACTORY_VERIFY_FIXTURE=<owner/repo> (falls back to origin GitHub remote if unset).
#
# Three explicit doctor outcomes:
#   STATUS: PASS (exit 0) — every check ran and passed with zero SKIPs and zero FAILs.
#   STATUS: SKIP (exit 0) — no check failed, but one or more checks were skipped/unmeasured
#                           (never reported as a clean PASS).
#   STATUS: FAIL (exit 1) — one or more checks failed (including broken core.hooksPath,
#                           non-zero verify-factory.sh exit, or an explicit --fixture /
#                           FACTORY_VERIFY_FIXTURE that cannot be reached).
set -u
fail=0
skip_count=0
FIXTURE_REPO="${FACTORY_VERIFY_FIXTURE:-}"
FIXTURE_EXPLICIT=0
if [ -n "$FIXTURE_REPO" ]; then
  FIXTURE_EXPLICIT=1
fi
while [ "$#" -gt 0 ]; do
  case "$1" in
    --fixture)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "FAIL: --fixture requires an <owner>/<repo> argument" >&2
        exit 2
      fi
      FIXTURE_REPO="$2"
      FIXTURE_EXPLICIT=1
      shift 2
      ;;
    --fixture=*)
      FIXTURE_REPO="${1#--fixture=}"
      if [ -z "$FIXTURE_REPO" ]; then
        echo "FAIL: --fixture requires an <owner>/<repo> argument" >&2
        exit 2
      fi
      FIXTURE_EXPLICIT=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--fixture <owner/repo> | <owner/repo>]"
      echo "Env:   FACTORY_VERIFY_FIXTURE=<owner/repo>"
      exit 0
      ;;
    *)
      FIXTURE_REPO="$1"
      FIXTURE_EXPLICIT=1
      shift
      ;;
  esac
done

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
  if [ -n "$HOOKS_PATH" ]; then
    if command -v node >/dev/null 2>&1 && [ -f "$GUARD" ]; then
      HOOK_OUT="$(node "$GUARD" --hooks "$PKG_ROOT" 2>&1)"
      HOOK_RC=$?
      HOOK_LINE="$(printf '%s\n' "$HOOK_OUT" | head -n 1)"
      if [ "$HOOK_RC" -eq 0 ]; then
        echo "ok: hook wiring ($HOOK_LINE)"
      else
        echo "FAIL: hook wiring check exited $HOOK_RC ($HOOK_LINE)"
        fail=1
      fi
    else
      echo "FAIL: cannot verify core.hooksPath (node or $GUARD missing)"
      fail=1
    fi
  else
    echo "SKIP: hook wiring check: core.hooksPath is unset"
    skip_count=$((skip_count + 1))
  fi
fi

if [ -f "$VERIFY" ]; then
  GATE_OUT="$(bash "$VERIFY" 2>&1)"
  GATE_RC=$?
  printf '%s\n' "$GATE_OUT" | grep -E '^(FAIL|XFAIL|SKIP):' || true
  printf '%s\n' "$GATE_OUT" | grep -vE '^(FAIL|XFAIL|SKIP):' | tail -n 5
  GATE_SKIPS="$(printf '%s\n' "$GATE_OUT" | grep -cE '^SKIP:' || true)"
  if [ "$GATE_RC" -ne 0 ]; then
    echo "FAIL: verify script exited $GATE_RC"
    fail=1
  elif [ "$GATE_SKIPS" -gt 0 ]; then
    echo "SKIP: verify script exited 0 with $GATE_SKIPS skipped check(s) (NOT A FULL PASS)"
    skip_count=$((skip_count + GATE_SKIPS))
  else
    echo "ok: verify script passed"
  fi
else
  echo "FAIL: missing $VERIFY"
  fail=1
fi

echo "--- worktrees ---"
if git -C "$PKG_ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git -C "$PKG_ROOT" worktree list 2>&1 || { echo "FAIL: git worktree list"; fail=1; }
else
  echo "SKIP: $PKG_ROOT is not a git work tree; skipping worktree check"
  skip_count=$((skip_count + 1))
fi

echo "--- fixture repo ---"
FIXTURE_SOURCE="param/env"
if [ -z "$FIXTURE_REPO" ] && git -C "$PKG_ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  REMOTE_URL="$(git -C "$PKG_ROOT" remote get-url origin 2>/dev/null || true)"
  if [ -n "$REMOTE_URL" ]; then
    FIXTURE_REPO="$(printf '%s' "$REMOTE_URL" | sed -nE 's#^(https?://github\.com/|git@github\.com:|ssh://git@github\.com/)([^/]+/[^/]+)$#\2#p')"
    FIXTURE_REPO="${FIXTURE_REPO%.git}"
    FIXTURE_SOURCE="git remote origin"
  fi
fi

if ! command -v gh >/dev/null 2>&1; then
  if [ "$FIXTURE_EXPLICIT" -eq 1 ]; then
    echo "FAIL: explicit fixture $FIXTURE_REPO requested, but gh CLI is not installed"
    fail=1
  else
    echo "SKIP: gh CLI not installed; skipping live fixture repo check"
    skip_count=$((skip_count + 1))
  fi
elif [ -z "$FIXTURE_REPO" ]; then
  echo "SKIP: no fixture repo configured (pass --fixture <owner/repo>, set FACTORY_VERIFY_FIXTURE, or configure a GitHub origin remote)"
  skip_count=$((skip_count + 1))
elif ! gh auth status >/dev/null 2>&1; then
  if [ "$FIXTURE_EXPLICIT" -eq 1 ]; then
    echo "FAIL: explicit fixture $FIXTURE_REPO requested, but gh is not authenticated (run 'gh auth login')"
    fail=1
  else
    echo "SKIP: gh is not authenticated (run 'gh auth login'); skipping live check for $FIXTURE_REPO"
    skip_count=$((skip_count + 1))
  fi
else
  echo "ok: gh authed"
  if gh repo view "$FIXTURE_REPO" --json visibility >/dev/null 2>&1; then
    echo "ok: repo $FIXTURE_REPO visible (from $FIXTURE_SOURCE)"
  else
    if [ "$FIXTURE_EXPLICIT" -eq 1 ]; then
      echo "FAIL: explicit fixture repo $FIXTURE_REPO unreachable (offline, missing, or no access)"
      fail=1
    else
      echo "SKIP: inferred repo $FIXTURE_REPO unreachable (offline, missing, or no access); skipping live check"
      skip_count=$((skip_count + 1))
    fi
  fi
fi

echo "--- doctor status ---"
if [ "$fail" -ne 0 ]; then
  echo "STATUS: FAIL"
  exit 1
elif [ "$skip_count" -gt 0 ]; then
  echo "STATUS: SKIP ($skip_count skipped check(s); NOT A FULL PASS)"
  exit 0
else
  echo "STATUS: PASS"
  exit 0
fi
