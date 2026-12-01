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
- `setup-report` prints the facts, the flow proposal, identity, hooks, gitignore, commit scopes,
  `Factory created. Scope: <dir>. Flow: <roles>.`, a check line, and a task-zero line.

## How to get to it (user POV)

- Run `/setup-factory` inside plain `pi`. The extension is installed as a Pi package; do not
  pass `-e`.

## Driving it with harness

Preconditions:

- Fresh temp dir with no `.pi/factory.json`.
- Extension loads as an installed Pi package, so `pi -p --no-session "prompt"` answers with no
  `-e` flag.

- **Setup.** Run `/setup-factory`. Expect: repo facts, the flow proposal, identity, hooks
  (`Hooks: installed core.hooksPath ...`), gitignore (`Gitignore: added .pi/ ...` or already
  ignored), commit scopes (`Commit scopes: recorded the observed set ...` or bootstrapped
  starter set), `Factory created. Scope: <dir>. Flow: <roles>.`, either
  `Check recorded: <cmd>. ...` or
  `No check found (no scripts/prove.sh, no package.json test script), so the verifier gate stays on the dispatch latch.`,
  and `Task zero underway. The head generates the verification skill at <dir>/.pi/skills/verify-*/SKILL.md before anything else.`
- **Confirm write.** Read `.pi/factory.json`. It contains `scopeDir`, `createdAt`, `agents`
  starting with `head`, `flow` with `roles`/`optional`/`agreedAt`, `identity` (`name`/`email`),
  `commitScopes`, and `mode: "on"`. Also confirm `.gitignore` contains `.pi/` and
  `git config --get core.hooksPath` points to the package's `scripts/hooks`. Optional roles
  detected from repo facts land in the flow, so a docs-and-tests repo writes more than four
  roles.
- **Ready check.** Run `/factory status` to confirm
  `Factory mode on for <dir>. Durable store: <dir>/.pi/factory/durable/factory.sqlite.` (note:
  bare `/factory` toggles mode off if already on; `/factory on` prints
  `Factory head active for <dir>. Send your request as a normal message.`).
- **Proof.** Save transcript and copy of `.pi/factory.json` under
  `.pi/factory/verify/<UTC-stamp>/setup-factory-init/`.

## Gotchas

- Identity detection reads **repo-local** git config (`git config --local user.name` /
  `user.email`), not global `~/.gitconfig`. On a fresh clone with only global git identity set,
  `/setup-factory` reports `No identity recorded: set git config user.name "..." and git config
  user.email "..." in this repo, then re-run /setup-factory to record it.` and omits `identity`
  from `.pi/factory.json` until local git config is set and `/setup-factory` is re-run.
- `.gitignore` modification: when `.pi/` is not already ignored in the target repo,
  `/setup-factory` appends `.pi/` to tracked `.gitignore`, leaving `M .gitignore` in the working
  tree until committed or ignored locally.
- Running `/setup-factory` twice does NOT refuse: it updates the existing factory in place
  (repairing hooks, `.gitignore`, identity, `commitScopes`, and check without touching existing
  roles/tasks). Delete `.pi` or use a fresh temp dir when testing fresh creation.
- Missing prerequisite: if `pi-subagents` is not installed (`subagent` tool absent),
  `/setup-factory` refuses with
  `Prerequisite check failed: Missing prerequisite: the "subagent" tool is not installed...` and
  writes nothing.
- A UI host asks `Use this flow?` with a `Core:` and `Optional:` body before writing. Headless
  print mode skips it and prints `No UI here, taking the full proposal.`. Under herdr,
  `agent prompt --wait` reports stalled until you confirm with
  `herdr agent send-keys <name> enter`. Herdr requires `HERDR_ENV=1`.
- `Factory created` without the `Flow:` list is incomplete output.
- Config written outside cwd scope (wrong directory) invalidates the run.
