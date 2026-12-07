# Commit Protocol

Every commit in a factory-configured repository is mechanically checked by `scripts/commit-guard.mjs` (via the local `commit-msg` hook and pre-merge range check).

## Rules
- **Format:** `type(scope): summary`
  - Allowed types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`
  - Required scope: must belong to `commitScopes` in `.pi/factory.json` (defaults to `factory`, `docs`, `agents`, `skills`, `scripts`, `chore` when unset)
  - Breaking change: `!` before `:` or `BREAKING CHANGE:` in the footer
  - Subject: concise, imperative, <= 72 chars, no trailing period, no `WIP` / `fixup!` / `squash!` / `Merge branch`
  - Good: `feat(factory): add exact-SHA review check`
  - Bad: `WIP: updated stuff.` (disallowed prefix, missing scope, trailing period)
- **Live scope check:** Before committing, read `commitScopes` from `.pi/factory.json` (or run `node "<pkg>/scripts/commit-guard.mjs" --example "<repo>"`) rather than guessing.
- **Identity gate:** Check `git config user.name && git config user.email` before committing. Never pass `-c`, `--author`, or `GIT_AUTHOR_*`/`GIT_COMMITTER_*` env overrides.
- **No bypasses:** Never use `--no-verify` or `git commit --amend` to dodge the hook. If `commit-msg` fails, fix the message and retry.
- **Atomic commits:** Group each logical change cleanly; never dump unrelated refactors, formatting churn, or untracked junk into the same commit.
