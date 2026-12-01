---
name: verify-factory
description: Drive and verify the zanish-factory Pi package — its extension commands/tools (/factory, /setup-factory, head dispatch, lanes, merge gate), the shell gate, the commit guard, and the model-only subagent handoff check. Use when proving setup, dispatch, merge gate, cleanup, or any change to extensions/factory.ts, agents/, skills/, or scripts/.
---

# Verify zanish-factory

zanish-factory is a Pi package, not a web app. The surface is the Pi extension at
`extensions/factory.ts` (registered by `package.json` → `pi.extensions`), which adds the
`/factory` and `/setup-factory` commands and the factory tools (`planVerdict`, `launchAgent`,
`ensureWorktree`, `runCheck`, `recordApproval`, `canMerge`, `mergeTask`, `cleanupTask`,
`requestHuman`, `doneForNow`, `setStatus`). There is no server, port, or browser UI. Config is
cwd-scoped at `.pi/factory.json`, and task state lives in `.pi/factory/durable/factory.sqlite`.

What proves it works:

- `scripts/verify-factory.sh` — the whole gate: static contract checks, commit-guard checks,
  the model-only subagent handoff regression check, and the behavioral tool gate. Exit 0 only
  when nothing failed.
- `scripts/verify-tools.mjs` — deterministic dummy-repo E2E: imports the real extension with a
  stub `ctx` and calls the real tool handlers. ~1 min. No model in the loop.
- `skills/verify-factory/scripts/check-model-only-handoff.mjs` — regression check proving
  `launchAgent` emits a direct-launch handoff matching `pi-subagents` 0.90.0 (`options={"skill":...}`,
  `cwd`, commit protocol, and role brief — and never misreports `pi-subagents` as missing) when
  `subagent` is registered with `exposure: "model-only"`.
- `skills/verify-factory/scripts/doctor.sh` — read-only preflight across extension, gate,
  hooks, worktrees, and optional fixture repo reachability.
- `scripts/check-commits.sh [repo]` — hook wiring plus `base..HEAD` range re-validation.
- `scripts/commit-guard.mjs` — the guard itself: `--example`, `--message-file <f>`,
  `--range <base..head> [repo]`, `--hooks [repo]`.
- A real Pi session (`pi -p --no-session "<command>"` or interactive `pi`) for the command
  surface.

There are no `node --test` suites and no `test` script today. The gate is the suite. If durable
tests are added later (`*.test.mjs`), run `node --test` and add that run to
`scripts/verify-factory.sh`; do not invent a second framework.

## Launch

No daemon. Pick the launch that matches the evidence you need.

- **Installed package:** when zanish-factory is installed via `pi install <path>`, plain `pi` in
  any directory already loads the extension. Never pass `-e <extension>`: that loads a second
  copy and splits state.
- **Installed checkout vs lane worktree:** a plain `pi` loads whichever checkout `pi list`
  points at (usually the main clone), not a separate worktree lane. For a lane commit, either
  run the deterministic gate inside the lane, drive the lane copy in an isolated Pi settings
  dir, or state plainly that a live `pi` run exercised the installed copy.
- **Print mode:** `pi -p --no-session "<command>"`. Factory command messages go to **stderr** in
  print mode (stdout is empty); do not discard stderr, and take the tail lines since host
  extensions may print warnings first. Slash commands cannot start a follow-up turn in print
  mode, so `/setup-factory` ends with the task-zero marker instead of running task zero.
- **Interactive / live TUI:** plain `pi` (add `--approve` / `-a` per `pi --help` when a trust
  prompt appears). Live TUI driving via Herdr needs `HERDR_ENV=1` and the `herdr` skill read
  first; without it, stay in print mode and say so.
- **Isolate with temp dirs:** copy the repo or run in `mktemp -d`, never share one cwd between
  instances (state is keyed by cwd, config is a single file). One writer per lane. Herdr panes
  need unique names per instance.
- **Built-in `bash` tool:** `-ne` and a narrow `-t` allowlist remove `bash`, so
  `ctx.executeTool("bash")` stops working and `runCheck` reports that the check did not run.
  Allowlist `bash` next to the factory tools when driving that surface.

Real command surface (fast, read-only):

```bash
cd <checkout-under-test>
pi -p --no-session "/factory status" 2>&1 | tail -n 1
# Factory mode off|on for <cwd>. Durable store: <cwd>/.pi/factory/durable/factory.sqlite.

pi -p --no-session "/factory tasks" 2>&1 | tail -n 1
# "No factory tasks yet. Durable store: ..." or one line per task with dispatched/lane state.
```

Unconfigured directory (no `.pi/factory.json`; factory writes nothing):

```bash
d=$(mktemp -d); cd "$d"
pi -p --no-session "/factory" 2>&1 | tail -n 2
# No factory found in this directory.
# Run /setup-factory to create one.
```

Deterministic launch (the primary verification launch):

```bash
cd <checkout-under-test>
bash scripts/verify-factory.sh
```

Ready signals:

- Deterministic gate: final line `N passed, 0 failed` and exit code 0 (any `XFAIL` line is a
  tracked known failure pointing to its active fix; any `SKIP` line means unmeasured).
- Command surface: `/factory` turns mode on and tells you to send requests as a normal message;
  `/setup-factory` prints `Factory created. Scope: <dir>. Flow: <roles>.`; unconfigured
  `/factory` prints `No factory found in this directory.` + `Run /setup-factory to create one.`

Hook note: `core.hooksPath` is repo-shared, so only one checkout can be wired at a time. In a
configured workspace where hook checks are active, wire the checkout you are measuring:

```bash
bash scripts/install-hooks.sh "$(git rev-parse --show-toplevel)"
# also wire an enclosing workspace repo if this checkout sits inside one
```

On a clean standalone clone (no `.pi/factory.json` and no `core.hooksPath`),
`scripts/verify-factory.sh` skips the three workspace-only guard checks honestly with `SKIP`
lines and runs the full static + behavioral suite.

## Doctor

Run `bash skills/verify-factory/scripts/doctor.sh` from the repo root (or `bash scripts/doctor.sh`
from this skill directory). Read-only preflight that checks:

- `node` version, current `HEAD` and branch, and `extensions/factory.ts` present;
- `core.hooksPath` and `node scripts/commit-guard.mjs --hooks` status;
- `bash scripts/verify-factory.sh` result (on a wired configured workspace: 162+ static checks
  and 629+ behavioral cases; on an unconfigured clean clone: 3 honest clean-clone `SKIP` lines
  plus the full static + behavioral suite);
- `git worktree list` for stray worktrees;
- optional `gh` auth and `Zane-dev16/factory-verify-fixture` visibility (warn-only:
  `warn: fixture repo unreachable` means the live round trip is unavailable, not that the
  extension is broken).

Read it before driving:

- `node` missing → stop; the guard and harness cannot run.
- `hooks wired: <repo> -> <checkout>/scripts/hooks` → good in a configured workspace. Any other
  path causes hook wiring checks to fail; run `scripts/install-hooks.sh` and re-doctor.
- A dirty tracked tree (`git status --porcelain --untracked-files=no -- . ':(exclude).pi'`)
  cannot prove a commit for `runCheck`. `.pi` is excluded on purpose so local evidence never
  dirties the tree.

## Drive

Use the cheapest rung that answers the question. Do not run a full Pi model turn to test a
deterministic handler.

### Rung 1 — Real command surface, read-only (seconds)

- Missing config: run `/factory` in a temp dir with no `.pi/factory.json`, expect the two-line
  fallback (`No factory found in this directory.` / `Run /setup-factory to create one.`).
- Status/tasks: run `/factory status` and `/factory tasks`. Never run bare `/factory` inside a
  configured workspace unless you intend to toggle mode off.
- Setup: `/setup-factory` writes `.pi/factory.json`, adds `.pi/` to `.git/info/exclude`
  (leaving the tracked `.gitignore` untouched and `git status` clean), wires `core.hooksPath`,
  records the effective git identity (local falling back to global) and `commitScopes`, and
  sends the task-zero brief with `triggerTurn: true`. Running `/setup-factory` a second time
  **updates the existing factory in place** (repairing hooks, the `.git/info/exclude` entry,
  identity, `commitScopes`, and check) rather than refusing. Drive setup via the harness or an
  isolated temp repo, not as an unisolated smoke test in a live workspace.

### Rung 2 — Targeted checks (~5–30 s)

- Model-only subagent handoff regression check:
  ```bash
  node skills/verify-factory/scripts/check-model-only-handoff.mjs
  ```
  Proves that when `pi-subagents` IS registered (`pi.getAllTools()` contains `subagent`) and
  nested `ctx.executeTool("subagent", ...)` fails with Pi's `"Tool subagent not found"`
  (because `subagent` is `exposure: "model-only"`), `launchAgent` returns a direct-launch
  handoff with the composed role brief and explicit `skill=...` value instead of falsely
  claiming `pi-subagents` is missing.
- Behavioral tool harness:
  ```bash
  node scripts/verify-tools.mjs
  ```
  Imports `extensions/factory.ts` from a sandbox copy and runs the real tool handlers against
  temp dummy repos (`/tmp/factory-tools-*`, `/tmp/factory-guard-*`). Knobs: `KEEP_ARTIFACTS=1`,
  `FACTORY_GATE_NESTED=1`, `FACTORY_HOST_MODULES=<dir>`.

### Rung 3 — Whole gate (serialize runs)

```bash
bash scripts/verify-factory.sh
```

Runs static contract checks, commit-guard checks, the model-only subagent handoff regression
check, and `scripts/verify-tools.mjs`. Serialize runs because the shell script writes fixed
`/tmp/factory-*.log` paths; `verify-tools.mjs` itself is parallel-safe (`mkdtemp` per case).

### Rung 4 — Live flows & known-good baseline

- **Head dispatch:** send a request as a normal message after `/factory` turns mode on
  (`/factory` takes no request argument). Head prompt injects scope dir, config JSON, agreed
  roles, and tool mechanics.
- **Lanes:** `ensureWorktree(taskId)` opens `.pi/factory/worktrees/<taskId>` on branch
  `factory/<taskId>`. Confirm with `git worktree list` and `/factory tasks` (`lane present at
  ...`, `lane missing at ...`, or `lane removed at ...` plus `dispatched: ...`).
- **Merge gate:** `canMerge` blocks paused/abandoned/merged, missing size verdict, undispatched
  builder, unresolved blocker, stale approvals, and any approval gap on the exact commit.
  Refusals carry `(dispatched: <roles|none>)` plus a `Next: ...` repair call. Reviewer and
  verifier approvals are always required (plus docs-updater and a per-task plan for
  architecture work, and a passing `runCheck` when a check is configured).
- **Verifier dispatch:** `launchAgent` for role `verifier` prepends `Verification skill: <path>.
  Read it and follow its Launch, Doctor, Drive, Evidence, and Cleanup steps against this task.
  Resolve skill-relative paths such as features/*.md against the skill directory (<skill-dir>),
  never against the task lane. A passing configured check is not verification by itself.`
- **Live TUI:** `herdr pane split`, `herdr agent start --kind pi`, `herdr agent prompt`,
  `herdr agent wait`, `herdr agent read` (or `herdr pane read`).
- **Known-good baseline:** archive `HEAD` into a temp enclosing repo with `.pi/factory.json`,
  run `npm install --no-audit --no-fund`, wire hooks with `scripts/install-hooks.sh`, commit
  with the recorded identity, and run `bash scripts/verify-factory.sh`. See `features/gate.md`.

Per-feature drive recipes and end states live in `features/`:

- `features/README.md` — verification map and isolation rules.
- `features/gate.md` — the whole gate (`scripts/verify-factory.sh`), counts, and known states.
- `features/tool-harness.md` — the deterministic behavioral harness (`scripts/verify-tools.mjs`).
- `features/commit-protocol.md` — hooks, guard, and pre-merge range check on a dummy repo.
- `features/factory-mode.md` — `/factory`, durable task state, lanes, approvals, and merge gate.
- `features/setup-factory-init.md` — `/setup-factory` scan, config write, update-in-place mode.
- `features/factory-fallback.md` — no-config two-line pointer vs `/factory status`.
- `features/head-dispatch-merge-gate.md` — head prompt, `launchAgent` handoff, lanes, `canMerge`,
  and `mergeTask`.
- `features/pause-stop-cleanup.md` — pause vs stop (`abandoned`) vs `cleanupTask`.
- `features/real-repo-fixture.md` — live round trip on `Zane-dev16/factory-verify-fixture`.

## Evidence

Write evidence under `<checkout>/.pi/factory/verify/<UTC-stamp>/` (gitignored by `.pi/`, and
excluded from `runCheck`'s dirty-tree check so evidence never dirties the commit under test).

Capture per run:

- the exact command and cwd;
- `git rev-parse HEAD` and the branch;
- exit code and full stdout/stderr (or terminal / herdr pane transcript for live runs);
- `git status --porcelain --untracked-files=no -- . ':(exclude).pi'` (must be empty for a
  commit-proving check);
- for the gate: the final `N passed, M failed` line plus `grep '^FAIL\|^XFAIL\|^SKIP'`. A `SKIP`
  line means unmeasured, never a pass; an `XFAIL` line is a tracked known failure until fixed;
- behavioral side effects where applicable: durable store `.pi/factory/durable/factory.sqlite`,
  `git worktree list`, `/factory tasks`, `gh pr status`, and any failing sandbox paths printed by
  `verify-tools.mjs`.

Report feature ID and entry point with each artifact, and confirm evidence survives teardown
(`ls -R .pi/factory/verify/`).

## Cleanup

- Kill only what you started; never kill by process name. Close any herdr panes you opened.
- Call `cleanupTask(taskId)` to remove a recorded lane (and for merged tasks, delete surviving
  local and `origin` remote lane branches); use `git worktree remove <path> --force` only for a
  lane you created by hand in a simulation. Never remove another task's lane.
- Delete temp dirs you created (`/tmp/factory-baseline`, `/tmp/factory-verify-*`,
  `/tmp/pi-verify-*`, `.pi-lens-probe-home/`, and any artifact dirs `verify-tools.mjs` left on
  failure).
- If you re-pointed `core.hooksPath` at a lane, restore the surviving checkout with
  `bash <main>/scripts/install-hooks.sh <repo...>`.
- Do not commit evidence; `.pi/` stays untracked. Confirm proof survives in
  `.pi/factory/verify/`.

## Helpers

- `scripts/doctor.sh` — read-only preflight. Run: `bash skills/verify-factory/scripts/doctor.sh`.
- `scripts/check-model-only-handoff.mjs` — regression check proving `launchAgent` hands off a
  direct launch (and does not falsely claim `pi-subagents` is missing) when `subagent` is
  registered as `model-only`. Run:
  `node skills/verify-factory/scripts/check-model-only-handoff.mjs [package-root]`.
