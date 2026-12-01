# zanish-factory

Pi factory package (`package.json`). Runs a head agent that dispatches a `builder` worker and a
cold `reviewer` gatekeeper directly through Pi's native `subagent` tool inside one git worktree
lane per task, stores task state in a durable SQLite ledger, and merges only when a passing
`runCheck` and a cold review from a fresh context (distinct from the author session) match the
exact commit.

## 1. Prerequisites

Check that you have:

- **Pi** (`pi --version`) — requires Pi with `@earendil-works/pi-ai >= 0.86.1` (declared in
  `pi-subagents`'s `peerDependencies`; `pi-subagents` has no `engines` field and leaves
  `@earendil-works/pi-coding-agent` at `*`, validated on Pi `1.6.0`) and a configured model
  provider (`auth.json` / `/login`)
- **Node.js `>=22.19.0`** (`node --version`) — floor required by `package.json` and
  `@earendil-works/pi-durable` (`node:sqlite`) for both the durable store and the gate
- **git** (`git --version`) and **bash**
- **GitHub CLI (`gh`)** (`gh --version`, `gh auth status`) authenticated to GitHub, **plus a
  GitHub remote** (`git remote -v`) on your target repo — required for the default PR merge step
- **Git identity** (`user.name` and `user.email`) configured on the target repo (see
  [Identity](#3-setup-a-project) below)
- **`pi-subagents`** (provides the `subagent` tool used for role dispatch — installed in step 2)

```bash
pi --version && node --version && git --version && gh --version | head -n 1 && gh auth status
```

**Factory can work without a GitHub remote:** planning (`planVerdict`), task worktree lanes
(`ensureWorktree`), builder and cold-reviewer subagent runs, `runCheck`, two-axis cold review
(`recordReview`), and the merge gate (`canMerge`) all work on a local-only git repository with
no remote and no `gh`. What does **not** work automatically is opening and merging a GitHub PR
— by default the head tries to open a PR via `gh`, hits a missing remote, and pauses via
`requestHuman` to ask before merging locally into your base branch (and remote branch deletion
during `cleanupTask` is skipped).

**Portability note (`runCheck` timeouts on macOS):** `runCheck` enforces a time bound on your
configured check command so a hung test suite cannot stall a task. On Linux it uses GNU
`timeout`; on macOS without GNU `timeout` (Homebrew `coreutils`) installed, `runCheck` falls
back to a built-in bounded-command timeout automatically so configured checks still run and
time out cleanly without installing `coreutils` *(requires the current `main`)*.

## 2. Install

Install `pi-subagents`, then clone this repo, install its runtime dependency
(`@earendil-works/pi-durable`), and register it with Pi. Order matters: run `npm install` before
`pi install` so `@earendil-works/pi-durable` is present when Pi loads the extension.

```bash
# Prerequisite subagent extension
pi install npm:pi-subagents

# Clone and install zanish-factory
git clone https://github.com/Zane-dev16/zanish-factory.git
cd zanish-factory
npm install
pi install "$PWD"          # add -l to install for one project only
```

### Verify the installation

Prove both package registration and the durable store:

```bash
pi list                    # lists npm:pi-subagents and your zanish-factory path

# Fails non-zero immediately if @earendil-works/pi-durable or node:sqlite is missing/broken
d=$(mktemp -d)
node scripts/durable-probe.mjs read "$d"
rm -rf "$d"
# Expected (stdout, exit 0): {"task":null,"events":[]}
```

Inside any project directory, run `/factory status` to prove the live extension opens the
durable SQLite store — `/factory status` opens the ledger and exits non-zero in `-p` mode if
`@earendil-works/pi-durable` is missing or broken (note the `2>&1` because Pi prints
slash-command output to **stderr** in `-p` mode). Inside a configured project (after
`/setup-factory`), `/factory tasks` reads the store and lists active tasks (printing any store
error without setting a non-zero exit code):

```bash
pi -p --no-session "/factory status" 2>&1
# Expected (stderr, exit 0): Factory mode off for <cwd>. Durable store: <cwd>/.pi/factory/durable/factory.sqlite.
# If @earendil-works/pi-durable is missing (exit 1): Durable store unavailable: @earendil-works/pi-durable is not installed...

# After /setup-factory, inspect the task list:
pi -p --no-session "/factory tasks" 2>&1
# Expected (stderr): No factory tasks yet. Durable store: <cwd>/.pi/factory/durable/factory.sqlite.
```

*(Non-zero exit on a broken store from `/factory status` requires the current `main`.)*

## 3. Setup a project

### Git identity (required before setup)

Check your effective git identity in the target repo before running `/setup-factory`:

```bash
git config user.name && git config user.email
```

If either value is unset, **`/setup-factory` fails** rather than writing a half-configured
`.pi/factory.json` *(requires the current `main`)*. Fix it in one line (drop `--local` or use
`--global` to set it across repos), then verify:

```bash
git config user.name "Your Name" && git config user.email "you@example.com"
git config user.name && git config user.email
```

### First-run sequence (interactive `pi` vs `pi -p`)

Pick one mode — they behave differently on `/setup-factory` and session continuity:

- **Interactive `pi` (recommended for first run):**
  1. `cd` into your project's git repository and launch `pi`.
  2. Type `/setup-factory` and confirm the flow prompt. Setup writes `.pi/factory.json`, wires
     hooks, turns **factory mode on automatically**, and starts **task zero** (which generates
     `.pi/skills/verify-<app>/SKILL.md`) in the same session.
  3. Once task zero finishes, send your first task as a plain message — do **not** run bare
     `/factory`, which would toggle mode **off**.
- **Print mode (`pi -p`, headless / scripted):**
  - Slash commands write their output to **stderr** (stdout is empty) — add `2>&1` when piping
    or capturing logs.
  - Slash commands cannot trigger a follow-up model turn in `-p` mode, so `/setup-factory` stops
    after writing `.pi/factory/task-zero.md`.
  - **Session continuity matters:** omit `--no-session` when you want to continue the same
    session with `pi -p -c` (for example, to answer a `requestHuman` pause such as a local-only
    merge prompt). Use `--no-session` only for one-shot read-only checks like `/factory tasks`.

Exact print-mode sequence from inside your project repo:

```bash
# 1. Initialize the factory (writes .pi/factory.json, wires hooks, enables factory mode)
pi -p "/setup-factory" 2>&1
# Expected tail (stderr):
#   Factory created. Scope: <repo>. Flow: builder, reviewer, ...
#   Check recorded: <cmd>. ...   (or: No check found ...)
#   Task zero underway. The head generates the verification skill at <repo>/.pi/skills/verify-*/SKILL.md before anything else.

# 2. Prove the durable store opens for this project
pi -p --no-session "/factory status" 2>&1
# Expected (stderr, exit 0):
#   Factory mode on for <repo>. Durable store: <repo>/.pi/factory/durable/factory.sqlite.
pi -p --no-session "/factory tasks" 2>&1
# Expected (stderr):
#   No factory tasks yet. Durable store: <repo>/.pi/factory/durable/factory.sqlite.

# 3. Run task zero in the saved session (generates .pi/skills/verify-<app>/SKILL.md)
pi -p -c "Continue with task zero."

# 4. Run your first task as a normal message (factory mode is already on)
pi -p "Add a small change and test it."
# If the head pauses with requestHuman (e.g. local-only repo with no GitHub remote), answer in the same session:
pi -p -c "Yes, merge locally into main and clean up the lane."
```

### What `/setup-factory` writes and wires

- `.pi/factory.json` — agreed flow, detected check command, git identity (local git config
  falling back to global/system), and `commitScopes` (observed from conventional git history,
  or bootstrapped from `package.json`/repo name + `docs`, `chore` for a fresh repo)
- `.git/info/exclude` — adds `.pi/` if git does not already ignore it, keeping factory state,
  worktrees, and evidence uncommitted without touching the tracked `.gitignore` or dirtying
  `git status`
- `core.hooksPath` — points at this package's tracked `commit-msg` hook
- `.pi/factory/task-zero.md` — starts task zero, which generates `.pi/skills/verify-<app>/SKILL.md`

Re-running `/setup-factory` later updates the existing configuration in place (repairing hooks,
`.git/info/exclude` ignore entry, identity, `commitScopes`, and check). Edit `commitScopes` in
`.pi/factory.json` at any time to change allowed commit scopes.

### First five minutes (copy-paste)

From a fresh machine with `pi`, `node >= 22.19`, `git`, and a configured Pi model provider:

```bash
# 1. Install pi-subagents + zanish-factory (npm install BEFORE pi install)
pi install npm:pi-subagents
git clone https://github.com/Zane-dev16/zanish-factory.git
cd zanish-factory
npm install
pi install "$PWD"

# 2. Prove package registration and the durable store (fails if pi-durable / node:sqlite is broken)
pi list
d=$(mktemp -d) && node scripts/durable-probe.mjs read "$d" && rm -rf "$d"

# 3. Run the deterministic engine gate (all static and behavioral assertions pass; 3 clean-clone SKIPs on an unconfigured clone)
bash scripts/verify-factory.sh

# 4. Set up your target git repo (ensure git identity is set first)
cd /path/to/your-repo
git config user.name && git config user.email
pi -p "/setup-factory" 2>&1
pi -p --no-session "/factory status" 2>&1
pi -p -c "Continue with task zero."
```

## 4. Verify factory works

Prove the installed factory engine works from inside your `zanish-factory` clone:

```bash
bash scripts/verify-factory.sh
```

This runs the static contract checks, commit-guard checks (skipping workspace-only hook/range
checks on an unconfigured clone), and the full deterministic behavioral tool suite
(`node scripts/verify-tools.mjs`; all assertions pass against temp repos).

For a full preflight (runtime, hooks, gate, worktrees, and optional live fixture check) or
per-feature verification recipes, use the verification skill shipped in this repo at
[`skills/verify-factory/SKILL.md`](skills/verify-factory/SKILL.md):

```bash
bash skills/verify-factory/scripts/doctor.sh
```

## 5. Run your first task

Once task zero has generated `.pi/skills/verify-<app>/SKILL.md`, factory mode is already active
(toggle anytime with `/factory off` or `/factory on`; avoid bare `/factory` when it is already
on). Send a normal message describing the change you want. The head records a size verdict,
opens a lane under `.pi/factory/worktrees/<taskId>`, dispatches a worker and a cold reviewer
directly via native `subagent` (`agent="delegate"`, `cwd=<lane>`), runs
the configured check, and merges only when the gate passes.

Inspect task state and lanes anytime with:

```bash
pi -p --no-session "/factory tasks" 2>&1
pi -p --no-session "/factory status" 2>&1
```
(Or type `/factory tasks` / `/factory status` inside an interactive `pi` session.)

## 6. When something fails

| Symptom | Cause & fix |
| --- | --- |
| `Missing prerequisite: the "subagent" tool is not installed` | Run `pi install npm:pi-subagents`, restart Pi, and re-run `/setup-factory`. |
| `Durable store unavailable: @earendil-works/pi-durable is not installed` | Run `npm install` inside your `zanish-factory` checkout (or `npm install @earendil-works/pi-durable@1.6.0`), then re-check with `node scripts/durable-probe.mjs read "$(mktemp -d)"` or `pi -p --no-session "/factory status" 2>&1`. |
| `/setup-factory` fails on missing identity / `No identity recorded` | Run `git config user.name "..." && git config user.email "..."` in the project repo, confirm with `git config user.name && git config user.email`, then re-run `/setup-factory`. |
| Merge pauses with `requestHuman` about no git remote / `gh` | Your repo has no GitHub remote or `gh` is unauthenticated. Reply in the same session (`pi -p -c "..."` in print mode) to authorize a local merge into your base branch, or add a GitHub remote and run `gh auth login`. |
| Slash command in `pi -p` prints nothing when piped | Pi writes slash-command output to **stderr** in print mode; append `2>&1`. |
| Commit rejected with `scope "..." is outside ...` | Use one of the listed scopes or edit `"commitScopes"` in `.pi/factory.json`. |
| `core.hooksPath` dangling after moving/re-cloning the package | Re-run `bash scripts/install-hooks.sh <repo-path>` from the current `zanish-factory` checkout. |
| Duplicate factory package loaded | Keep only one `zanish-factory` entry across global and project `pi list` output (`pi remove <old-source>`). |

For engine internals — authority split, durable task state, lane recovery, `commitScopes`, and
version pin — see [`docs/durable.md`](docs/durable.md).

## Licence

MIT. See [`LICENSE`](LICENSE).
