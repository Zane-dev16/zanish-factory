# Setup factory init

Setup creates a cwd-scoped factory: scans the directory, proposes a core plus optional flow, and
writes `.pi/factory.json` with `scopeDir`, `createdAt`, `agents` (head plus every agreed role),
a `flow` block recording roles, optional roles, and `agreedAt`, plus `identity`, `commitScopes`,
`mode: "on"`, and a `check` command when the repo has one.

## Sub-features

- `setup-scan` inspects the directory before writing config.
- `setup-write` stores `scopeDir`, `createdAt`, `agents` (head plus core and any accepted
  optional roles), `flow` (`roles`, `optional`, `agreedAt`), `identity`, `commitScopes`, and
  `mode: "on"`.
- `setup-report` prints the facts, the flow proposal, identity, hooks, git ignore, commit
  scopes, `Factory created. Scope: <dir>. Flow: <roles>.`, a check line, and a task-zero line.

## How to get to it (user POV)

- Run `/setup-factory` inside plain `pi`. The extension is installed as a Pi package; do not
  pass `-e`.

## Driving it with harness

Preconditions:

- Fresh temp dir with no `.pi/factory.json`.
- Extension loads as an installed Pi package, so `pi -p --no-session "prompt"` answers with no
  `-e` flag.

- **Setup.** Run `/setup-factory`. Expect: repo facts, the flow proposal, identity, hooks
  (`Hooks: installed core.hooksPath ...`), git ignore (`Gitignore: added .pi/ to
  <repo>/.git/info/exclude`, or `.pi/ already ignored in <matching rule>`), commit scopes
  (`Commit scopes: recorded the observed set ...` or bootstrapped starter set),
  `Factory created. Scope: <dir>. Flow: <roles>.`, either
  `Check recorded: <cmd>. ...` or
  `No check found (no scripts/prove.sh, no package.json test script), so the merge gate rests on the cold review verdict.`,
  and `Task zero underway. The head generates the verification skill at <dir>/.pi/skills/verify-*/SKILL.md before anything else.`
- **Confirm write.** Read `.pi/factory.json`. It contains `scopeDir`, `createdAt`, `agents`
  starting with `head`, `flow` with `roles`/`optional`/`agreedAt`, `identity` (`name`/`email`
  from the repo's effective git config: local first, then global/system), `commitScopes`, and
  `mode: "on"`. Also confirm `<repo>/.git/info/exclude` contains `.pi/`, the tracked
  `.gitignore` is byte-identical to before, `git status --porcelain` is empty, `git check-ignore
  .pi/` exits 0, and `git config --get core.hooksPath` points to the package's `scripts/hooks`.
  Optional roles detected from repo facts land in the flow, so a docs-and-tests repo writes
  more than four roles.
- **Ready check.** Run `/factory status` to confirm
  `Factory mode on for <dir>. Durable store: <dir>/.pi/factory/durable/factory.sqlite.` (note:
  bare `/factory` toggles mode off if already on; `/factory on` prints
  `Factory head active for <dir>. Send your request as a normal message.`).
- **Proof.** Save transcript and copy of `.pi/factory.json` under
  `.pi/factory/verify/<UTC-stamp>/setup-factory-init/`.

## Gotchas

- Identity detection reads the repo's **effective** git config (`git config user.name` /
  `user.email`), which is repo-local first and falls back to global/system — the same lookup
  `scripts/commit-guard.mjs` uses for the commit it later validates. A fresh clone whose
  identity lives only in `~/.gitconfig` records that global identity. A git repo with no local
  and no global identity, and a non-git directory (where the host's global identity must not
  leak in), report `No identity recorded: set git config user.name "..." and git config
  user.email "..." (local or global), then re-run /setup-factory to record it.` and omit
  `identity` from `.pi/factory.json` until a git identity exists and `/setup-factory` is re-run.
- `.pi/` is ignored through `.git/info/exclude` (resolved with `git rev-parse --git-path
  info/exclude`, so linked worktrees share the gitdir's exclude file), never by editing the
  tracked `.gitignore`. When git already ignores `.pi/` through any rule — tracked `.gitignore`,
  `.git/info/exclude`, or a global excludes file — setup reports `Gitignore: .pi/ already
  ignored in <source> (unchanged)` and writes nothing. The tracked tree stays clean (`git status
  --porcelain` empty).
- Running `/setup-factory` twice does NOT refuse: it updates the existing factory in place
  (repairing hooks, `.git/info/exclude` ignore entry, identity, `commitScopes`, and check
  without touching existing roles/tasks). Delete `.pi` or use a fresh temp dir when testing
  fresh creation.
- Missing prerequisite: if `pi-subagents` is not installed (`subagent` tool absent),
  `/setup-factory` refuses with
  `Prerequisite check failed: Missing prerequisite: the "subagent" tool is not installed...` and
  writes nothing.
- A UI host asks `Use this flow?` with a `Core:` and `Optional:` body before writing — confirm
  the interactive TTY prompt (Enter) to proceed. Headless print mode skips it and prints
  `No UI here, taking the full proposal.`. (If automating an interactive TUI with an optional
  multiplexer such as `tmux` or `herdr`, send Enter to confirm the prompt.)
- `Factory created` without the `Flow:` list is incomplete output.
- Config written outside cwd scope (wrong directory) invalidates the run.
