# Commit Protocol

Every commit in a factory-configured repository is mechanically checked by `scripts/commit-guard.mjs` (via the local `commit-msg` hook and pre-merge range check).

## Rules
- **Format:** `type(scope): summary`
  - Allowed types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`
  - Required scope: must belong to `commitScopes` in `.pi/factory.json` (defaults to `factory`, `docs`, `agents`, `skills` when unset)
  - Summary: imperative, starts lowercase, no trailing period, total subject <= 72 characters
  - No `wip`, `fixup`, or `squash` markers
- **Identity:** `git config user.name` and `user.email` must match `identity` in `.pi/factory.json` exactly. Never use `GIT_AUTHOR_*`/`GIT_COMMITTER_*` env overrides, `-c`, or `--author`.
- **Never bypass hooks:** Do not use `--no-verify`; pre-merge range checks re-validate every commit in `base..HEAD`.

## Managing Scopes
Edit `"commitScopes": ["my-app", "docs", "chore"]` in `.pi/factory.json` at any time (each entry matches `^[a-z-]+$`). The guard reads it live on the next commit.
