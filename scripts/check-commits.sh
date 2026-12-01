#!/usr/bin/env bash
# Pre-merge range check in one line: verify the hook wiring, then range-check base..HEAD
# through the commit guard. A workspace's configured check appends this one line:
#   bash '<pkg>/scripts/check-commits.sh' "$(git rev-parse --show-toplevel)"
# so the base-branch repo's whole lane range is re-validated before a merge.
#
# Usage: scripts/check-commits.sh [repo]   (repo defaults to .)
#
# Base resolution order (each verified to be a commit):
#   origin/HEAD (via symbolic-ref refs/remotes/origin/HEAD), origin/main, origin/master,
#   main, master.
#
# Honest SKIP audit — what each exit-0 SKIP path can and cannot hide:
#   1. No base branch resolved (origin/HEAD, origin/main, origin/master, main, master all absent):
#      - Hook wiring (`--hooks`) STILL runs and FAILS if broken; only the range check is skipped.
#      - CAN hide: non-protocol commits in history on repos whose default branch is not main/master
#        and has no origin/HEAD, or shallow clones without a fetched base ref.
#      - CANNOT hide: broken core.hooksPath / missing commit-msg hook, or any repo where one of
#        the 5 standard base refs resolves.
#   2. Unborn HEAD (valid git repo with no HEAD commit yet):
#      - Hook wiring (`--hooks`) STILL runs and FAILS if broken; only the range check is skipped.
#      - CAN hide: nothing about existing commits (there are none); could hide a corrupt symbolic
#        HEAD pointing at an unborn ref if commits were expected.
#      - CANNOT hide: broken hook wiring, or any repo with a valid HEAD commit.
#
# Note: non-git / unreadable $REPO is NOT skipped — it prints FAIL and exits 1 so a miswired path
# or corrupt .git directory can never masquerade as a pass.
# Output explicitly distinguishes measured passes (`PASS: check-commits ...`) from partial/unmeasured
# runs (`SKIP: ...` + `SKIP: check-commits ... nothing to measure; not a pass`).
set -u
REPO="${1:-.}"
PKG="$(cd "$(dirname "$0")/.." && pwd)"

if ! git -C "$REPO" rev-parse --git-dir >/dev/null 2>&1; then
  echo "FAIL: $REPO is not a git repo (cannot check hooks or commit range)"
  exit 1
fi

# Always check hook wiring first — even if no base branch or HEAD commit exists yet, broken hooks
# must never be hidden behind a range SKIP.
node "$PKG/scripts/commit-guard.mjs" --hooks "$REPO" || exit $?

if ! git -C "$REPO" rev-parse --verify --quiet "HEAD^{commit}" >/dev/null 2>&1; then
  echo "SKIP: no HEAD commit to measure (unborn branch; range check not run — NOT A PASS)"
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
  echo "SKIP: no base branch (origin/HEAD, origin/main, origin/master, main, master) to measure (range check not run — NOT A PASS)"
  exit 0
fi

RANGE_OUT="$(node "$PKG/scripts/commit-guard.mjs" --range "$BASE..HEAD" "$REPO" 2>&1)"
RANGE_RC=$?
printf '%s\n' "$RANGE_OUT"
if [ "$RANGE_RC" -ne 0 ]; then
  exit "$RANGE_RC"
fi
if printf '%s\n' "$RANGE_OUT" | grep -qF "range clean: no commits in range"; then
  echo "SKIP: range $BASE..HEAD has 0 commits to check (nothing to measure — NOT A PASS)"
else
  echo "PASS: check-commits verified hooks and range $BASE..HEAD"
fi
exit 0
