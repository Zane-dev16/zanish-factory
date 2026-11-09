#!/usr/bin/env bash
# Install the factory commit hook: point core.hooksPath at the tracked hooks dir (absolute).
# Run it in every repo that hosts factory commits. With no arguments it installs for the
# package repo; pass repo paths to cover others (e.g. the workspace repo). Re-run it whenever
# the package moves to another checkout (merge, re-clone, lane cleanup) so the path never dangles.
set -u
PKG="$(cd "$(dirname "$0")/.." && pwd)"
HOOKS="$PKG/scripts/hooks"
targets=("${@:-$PKG}")
for repo in "${targets[@]}"; do
  if ! git -C "$repo" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    echo "skip: not a git repo: $repo"
    continue
  fi
  git -C "$repo" config core.hooksPath "$HOOKS"
  echo "installed: $repo -> core.hooksPath=$HOOKS"
done
