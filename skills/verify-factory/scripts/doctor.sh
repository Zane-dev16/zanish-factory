#!/usr/bin/env bash
# Read-only preflight: extension present, runtime/hooks status, gate green, no stray worktrees.
# Cwd-independent: resolves the factory package root from this script's location.
# Usage: doctor.sh [--fixture <owner/repo> | <owner/repo>]
# Optional env: FACTORY_VERIFY_FIXTURE=<owner/repo> (falls back to origin GitHub remote if unset).
set -u
fail=0
FIXTURE_REPO="${FACTORY_VERIFY_FIXTURE:-}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --fixture)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "FAIL: --fixture requires an <owner>/<repo> argument" >&2
        exit 2
      fi
      FIXTURE_REPO="$2"
      shift 2
      ;;
    --fixture=*)
      FIXTURE_REPO="${1#--fixture=}"
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--fixture <owner/repo> | <owner/repo>]"
      echo "Env:   FACTORY_VERIFY_FIXTURE=<owner/repo>"
      exit 0
      ;;
    *)
      FIXTURE_REPO="$1"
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
  echo "warn: gh CLI not installed; install GitHub CLI (gh) and run 'gh auth login' to check live fixture repos"
elif [ -z "$FIXTURE_REPO" ]; then
  echo "skip: no fixture repo configured (pass --fixture <owner/repo>, set FACTORY_VERIFY_FIXTURE, or configure a GitHub origin remote)"
elif ! gh auth status >/dev/null 2>&1; then
  echo "warn: gh is not authenticated (run 'gh auth login'); skipping live check for $FIXTURE_REPO"
else
  echo "ok: gh authed"
  if gh repo view "$FIXTURE_REPO" --json visibility >/dev/null 2>&1; then
    echo "ok: repo $FIXTURE_REPO visible (from $FIXTURE_SOURCE)"
  else
    echo "warn: repo $FIXTURE_REPO unreachable (offline, missing, or no access); skipping live check"
  fi
fi

exit "$fail"
