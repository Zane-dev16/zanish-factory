---
name: commit-protocol
description: Factory commit protocol: the recorded factory identity in .pi/factory.json that git config must match, conventional messages with a per-workspace scope set, the tracked local hook, and the pre-merge range check.
---

# Commit protocol

This is the factory's commit protocol. It is delivered BY PATH, never registered in
`package.json` `pi.skills`: pi.skills registration publishes a skill into the main session's
shared catalog, where every child would see it. Delivered by path in the launch brief, it stays
role-private — only builder and head receive it.

This protocol and `scripts/commit-guard.mjs` (resolved relative to the package root) are
self-contained and authoritative. Every commit must follow Conventional Commits:

- **Format:** `type(scope): summary` with an allowed type (`feat`, `fix`, `docs`, `style`,
  `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`), imperative lowercase summary,
  no trailing period, and <=72 characters.
- **Identity:** author and committer must come from `git config` (`user.name` / `user.email`) and
  match the recorded identity in `.pi/factory.json` — no `GIT_AUTHOR_*` / `GIT_COMMITTER_*` env
  overrides, no `-c`, no `--author`.

Optional host hook: if you maintain a local `standard-commit` skill, point
`FACTORY_STANDARD_COMMIT_SKILL` at its file (the extension also checks the default lookup path
`~/.agents/skills/standard-commit/SKILL.md` when that env var is unset) and it will be linked
alongside this protocol. Nothing requires it.

## Scope set

The scope is required and must be one of the workspace's declared set: the top-level
`commitScopes` array in the nearest `.pi/factory.json` (a non-empty array of strings matching
the `[a-z-]+` grammar). When the config is absent or the array is invalid, the default set
applies:

    factory | docs | agents | skills

No other scope passes. `scripts/commit-guard.mjs` enforces exactly this, and a rejection names
the declared set plus a valid example using a declared scope.

How a repo acquires its scopes:

- **Existing conventional history:** `/setup-factory` observes scopes in recent commit subjects
  and records that set in `.pi/factory.json` under `commitScopes`.
- **Fresh repo (no conventional commits yet):** `/setup-factory` bootstraps a starter set
  derived from `package.json`'s unscoped `name` (or the repo directory name, falling back to
  `app`) plus `docs` and `chore` — or accepts a custom comma-separated list in interactive UI —
  so the very first commit can use the project's own scope instead of the factory defaults.
- **Manual changes anytime:** edit the top-level `"commitScopes": ["my-app", "docs", "chore"]`
  array in `<repo>/.pi/factory.json`. Every entry must match `^[a-z-]+$`.

## Local hook

`scripts/install-hooks.sh` points `core.hooksPath` at the tracked hooks dir
(`scripts/hooks`, absolute) so the tracked `commit-msg` hook runs
`node scripts/commit-guard.mjs --message-file <file>` on every commit. A rejection prints the
reason and a valid example line. Run the installer in every repo that hosts factory commits;
it defaults to the package repo and accepts any additional repo paths as arguments (for example,
an enclosing project repo if the package sits inside one). When the package moves to another checkout (merge, re-clone, lane cleanup), re-run
the installer from that checkout so `core.hooksPath` never dangles.

## Pre-merge range check

The configured gate (`scripts/verify-factory.sh`) runs
`node scripts/commit-guard.mjs --range <base>..HEAD` and `--hooks` before any merge. The range
check re-checks every commit in the range — including ones made with `--no-verify` or outside
the normal path — and rejects any commit whose author or committer is not the recorded factory
identity. A clean range passes; a bad one fails the gate. A workspace whose configured check is
a `bash <script>` file it owns wires the same check in one line:

    bash '<package>/scripts/check-commits.sh' "$(git rev-parse --show-toplevel)"

`scripts/check-commits.sh [repo]` resolves the base in order (origin/HEAD, origin/main,
origin/master, main, master), runs the hook wiring check and the range check, and prints a SKIP
line with no clean-range claim when no base resolves. `/setup-factory` appends this line to a
check it can edit and prints it as advice otherwise.

## Honest limit

Catalog isolation is the guarantee: a role-private skill delivered by path never enters the
shared skill list, so a child receives it only when a brief names it. It is not a filesystem
boundary: a child with read or bash can still find and open the file, from a briefed path or
by searching the checkout. Do not claim stronger isolation.
