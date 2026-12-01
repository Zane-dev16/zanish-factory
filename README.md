# zanish-factory

Pi factory package (`package.json`). Runs a head agent that dispatches a `builder` worker and a
cold `reviewer` gatekeeper directly through Pi's native `subagent` tool inside one git worktree
lane per task, stores task state in a durable SQLite ledger, and merges only when a passing
`runCheck` and a cold review from a fresh context (distinct from the author session) match the
exact commit.

## 1. Prerequisites

Check that you have:

- **Pi** (`pi --version`), **Node.js** (`node --version`), and **git** (`git --version`)
- A target **git repository** with `user.name` and `user.email` configured:
  ```bash
  git config user.name && git config user.email
  ```
- **`pi-subagents`** (provides the `subagent` tool used for role dispatch — installed in step 2)

## 2. Install

Install `pi-subagents`, then clone this repo, install its runtime dependency
(`@earendil-works/pi-durable`), and register it with Pi. Order matters: run `npm install` before
`pi install` so `@earendil-works/pi-durable` is present when Pi loads the extension.

```bash
# Prerequisite subagent extension
pi install npm:pi-subagents

# Clone and install zanish-factory (use the SSH URL if the repo is private)
git clone <repo-url> zanish-factory
cd zanish-factory
npm install
pi install "$PWD"          # add -l to install for one project only
```

Verify the install from any directory:

```bash
pi list                    # lists npm:pi-subagents and your zanish-factory path
pi -p --no-session "/factory status"
# Expected: Factory mode off for <cwd>. Durable store: <cwd>/.pi/factory/durable/factory.sqlite.
```

## 3. Setup a project

Inside your project's git repository, run:

```text
/setup-factory
```

What setup writes and wires:

- `.pi/factory.json` — agreed flow, detected check command, git identity (local git config
  falling back to global/system), and `commitScopes` (observed from conventional git history,
  or bootstrapped from `package.json`/repo name + `docs`, `chore` for a fresh repo)
- `.git/info/exclude` — adds `.pi/` if git does not already ignore it, keeping factory state,
  worktrees, and evidence uncommitted without touching the tracked `.gitignore` or dirtying
  `git status`
- `core.hooksPath` — points at this package's tracked `commit-msg` hook
- `.pi/factory/task-zero.md` — starts task zero, which generates `.pi/skills/verify-<app>/SKILL.md`
  (in headless/print mode, send one follow-up prompt such as `Continue with task zero.`)

Re-running `/setup-factory` later updates the existing configuration in place (repairing hooks,
`.git/info/exclude` ignore entry, identity, `commitScopes`, and check). Edit `commitScopes` in
`.pi/factory.json` at any time to change allowed commit scopes.

## 4. Verify factory works

Prove the installed factory engine works from inside your `zanish-factory` clone:

```bash
bash scripts/verify-factory.sh
```

This runs the static contract checks, commit-guard checks (skipping workspace-only hook/range
checks on an unconfigured clone), and the full deterministic behavioral tool suite
(`node scripts/verify-tools.mjs`, 520+ assertions against temp repos).

For a full preflight (runtime, hooks, gate, worktrees, and optional live fixture check) or
per-feature verification recipes, use the verification skill shipped in this repo at
[`skills/verify-factory/SKILL.md`](skills/verify-factory/SKILL.md):

```bash
bash skills/verify-factory/scripts/doctor.sh
```

## 5. Run your first task

Once task zero has generated `.pi/skills/verify-<app>/SKILL.md`, factory mode is active (toggle
anytime with `/factory` or `/factory off`). Send a normal message describing the change you want.
The head records a size verdict, opens a lane under `.pi/factory/worktrees/<taskId>`, dispatches
a worker and a cold reviewer directly via native `subagent` (`agent="delegate"`, `cwd=<lane>`,
explicit `options.skill`), runs the configured check, and merges only when the gate passes.

Inspect task state and lanes anytime with:

```text
/factory tasks
/factory status
```

## 6. When something fails

| Symptom | Cause & fix |
| --- | --- |
| `Missing prerequisite: the "subagent" tool is not installed` | Run `pi install npm:pi-subagents`, restart Pi, and re-run `/setup-factory`. |
| `the factory store needs @earendil-works/pi-durable` | Run `npm install` inside your `zanish-factory` checkout (or `npm install @earendil-works/pi-durable@1.6.0`). |
| `No identity recorded` | Run `git config user.name "..."` and `git config user.email "..."` in the project repo, then re-run `/setup-factory`. |
| Commit rejected with `scope "..." is outside ...` | Use one of the listed scopes or edit `"commitScopes"` in `.pi/factory.json`. |
| `core.hooksPath` dangling after moving/re-cloning the package | Re-run `bash scripts/install-hooks.sh <repo-path>` from the current `zanish-factory` checkout. |
| Duplicate factory package loaded | Keep only one `zanish-factory` entry across global and project `pi list` output (`pi remove <old-source>`). |

For engine internals — authority split, durable task state, lane recovery, `commitScopes`, version
pin, and acceptance evidence — see [`docs/durable.md`](docs/durable.md).

## Licence

MIT. See [`LICENSE`](LICENSE).
