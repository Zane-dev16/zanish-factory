#!/usr/bin/env bash
# Pre-merge range check in one line: verify the hook wiring, then range-check base..HEAD
# through the commit guard. A workspace's configured check appends this one line:
#   bash '<pkg>/scripts/check-commits.sh' "$(git rev-parse --show-toplevel)"
# so the base-branch repo's whole lane range is re-validated before a merge.
#
# Usage: scripts/check-commits.sh [repo]   (repo defaults to .)
#
# The base resolves in this order, each verified to be a commit:
# origin/HEAD (via symbolic-ref refs/remotes/origin/HEAD), origin/main, origin/master,
# main, master. No resolvable base prints a SKIP line and exits 0 WITHOUT claiming a clean
# range; a range that was never measured must never count as a pass.
set -u
REPO="${1:-.}"
PKG="$(cd "$(dirname "$0")/.." && pwd)"

if ! git -C "$REPO" rev-parse --git-dir >/dev/null 2>&1; then
  echo "SKIP: $REPO is not a git repo"
  exit 0
fi

BASE=""
if ref="$(git -C "$REPO" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null)" \
  && [ -n "$ref" ] \
  && git -C "$REPO" rev-parse --verify --quiet "${ref}^{commit}" >/dev/null 2>&1; then
  BASE="$ref"
else
  for ref in origin/main origin/master main master; do
    if git -C "$REPO" rev-parse --verify --quiet "${ref}^{commit}" >/dev/null 2>&1; then
      BASE="$ref"
      break
    fi
  done
fi

if [ -z "$BASE" ]; then
  echo "SKIP: no base branch (origin/HEAD, origin/main, origin/master, main, master) to measure"
  exit 0
fi

if ! git -C "$REPO" rev-parse --verify --quiet "HEAD^{commit}" >/dev/null 2>&1; then
  echo "SKIP: no HEAD commit to measure"
  exit 0
fi

node "$PKG/scripts/commit-guard.mjs" --hooks "$REPO" || exit $?
node "$PKG/scripts/commit-guard.mjs" --range "$BASE..HEAD" "$REPO" || exit $?
