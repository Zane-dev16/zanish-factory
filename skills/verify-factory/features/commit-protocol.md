# Feature: the commit protocol

**What it is.** Three scripts enforce one commit protocol per workspace:

- `scripts/commit-guard.mjs` — validates one commit message (`--message-file`), re-validates a
  whole range (`--range base..head [repo]`), checks wiring (`--hooks [repo]`), and prints a valid
  example (`--example`). Identity, conventional subject, and allowed scopes come from the
  nearest `.pi/factory.json` (recorded `identity` and `commitScopes`); a missing or unreadable
  config fails closed. Environment identity overrides are rejected.
- `scripts/hooks/commit-msg` — the tracked hook; routes every commit message through the guard.
- `scripts/install-hooks.sh [repo...]` — points `core.hooksPath` at the tracked hooks dir
  (absolute path, so it is checkout-specific).
- `scripts/check-commits.sh [repo]` — one line that checks hook wiring, then re-validates
  `base..HEAD`; the factory appends it to a workspace's configured check.

**How a user reaches it.** Every `git commit` in a wired repo; `check-commits.sh` runs as part
of a task's check (and as part of the package gate's own guard section).

**How to drive it (dummy repo, no model).**

```bash
PKG="$(pwd)"
D=$(mktemp -d /tmp/factory-verify-proto.XXXXXX)
cd "$D" && git init -q -b main
git config user.name "Test Dev"; git config user.email "dev@example.com"
mkdir .pi
printf '%s\n' '{"identity":{"name":"Test Dev","email":"dev@example.com"},"commitScopes":["factory","docs"]}' > .pi/factory.json
bash "$PKG/scripts/install-hooks.sh" "$D"
git add -A && git commit -q -m 'chore(factory): seed the workspace'

# rejected by the hook
echo x > note.txt; git add note.txt
git commit -m 'wip stuff'
# FAIL: "wip stuff" carries a WIP/fixup/squash marker
# Valid example: feat(factory): enforce the commit protocol   (exit 1)

# a bypass with a foreign identity lands locally ...
git checkout -q -b lane
GIT_AUTHOR_NAME=factory-head GIT_AUTHOR_EMAIL=head@factory.local \
GIT_COMMITTER_NAME=factory-head GIT_COMMITTER_EMAIL=head@factory.local \
  git commit -q --no-verify -m 'docs(docs): smuggle a commit'

# ... and the range check catches it
bash "$PKG/scripts/check-commits.sh" "$D"
# hooks wired: ...
# FAIL: <sha> author factory-head <head@factory.local> is not the recorded factory identity Test Dev <dev@example.com>
# Valid example: feat(factory): enforce the commit protocol   (exit 1)

# a clean lane commit on the base branch passes
git checkout -q main; git checkout -q -b lane2
echo q > q.txt; git add q.txt; git commit -q -m 'docs(docs): clean lane commit'
bash "$PKG/scripts/check-commits.sh" "$D"
# range clean: 1 commit(s) checked   (exit 0)
```

The range is measured against the first resolvable base: `origin/HEAD`, then `origin/main`,
`origin/master`, `main`, `master`. With commits sitting on `main` itself the range is empty and
prints `range clean: no commits in range`; put the commits on a lane branch to exercise it. No
resolvable base prints `SKIP: no base branch ...` and exits 0 without claiming a clean range.

**What end state proves it works.** The bad message is rejected by the hook; the foreign-identity
bypass is named by `check-commits.sh` with its sha and identity; the clean lane commit gives
`range clean: 1 commit(s) checked` and exit 0. Scope and type violations behave the same way:
`feat(ui): ...` fails when `ui` is not in `commitScopes`.

**Honest limit.** The range check re-validates commit content, not whether the hook ran. A
`--no-verify` commit with the recorded identity and a valid conventional subject is
indistinguishable from a hooked commit and passes; it also violates nothing the guard checks.
The guard's strength is that any other identity, scope, or subject is rejected in history,
regardless of how it got there.
