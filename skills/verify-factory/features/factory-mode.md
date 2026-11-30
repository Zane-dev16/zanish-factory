# Feature: factory mode, task state, and the merge gate

**What it is.** The extension's user surface: `/factory` toggles mode (`on | off | status |
tasks`); `/setup-factory` creates or updates the workspace config; the tools move a task through
`planVerdict`, `launchAgent`, `ensureWorktree`, `runCheck`, `recordApproval`, `canMerge`,
`mergeTask`, `cleanupTask`, with `setStatus`, `requestHuman`, and `doneForNow` alongside.

State lives in the workspace, not the package:

- `.pi/factory.json` — scope, agreed roles, identity, commit scopes, configured check.
- `.pi/factory/durable/factory.sqlite` — task state (status, size, commit, role sessions,
  approvals with their terminal session receipts, check, lane, events); WAL sidecars. The old
  per-task JSON and markdown files are inert; the engine writes neither.
- `.pi/factory/worktrees/<taskId>` — the task lane; `.pi/factory/plan/<taskId>.md` — the plan.
- `.pi/factory/task-zero.md` — the task-zero brief.

**How a user reaches it.** In a Pi session in the workspace run `/factory`, `/factory status`,
`/factory tasks`. Headless, cheap, and read-only:

```bash
cd <workspace-under-test>
pi -p --no-session "/factory status" 2>&1 | tail -n 1
# Factory mode on|off for <cwd>. Durable store: <cwd>/.pi/factory/durable/factory.sqlite.

pi -p --no-session "/factory tasks" 2>&1 | tail -n 1
# No factory tasks yet. Durable store: ...   or one line per task:
# <id>: <status>, <size>, <commit>, dispatched: ..., missing: <approvals>, lane present/missing ...
```

Factory messages go to stderr in print mode; keep stderr and take the tail line. Bare `/factory`
in a configured workspace toggles mode; only use it in an unconfigured temp dir, where it prints
`No factory found in this directory.` and writes nothing factory-owned. The host may create
`.pi-lens-probe-home/` probe logs in the cwd.

**How to drive the tool surface.** Use `scripts/verify-tools.mjs`; it calls the real handlers
against dummy repos. Useful cases to grep:

```bash
node scripts/verify-tools.mjs > /tmp/tools.out 2>&1
grep -E 'approval|merge gate|cleanupTask|role session|setup-factory records' /tmp/tools.out
```

Drive a real lane only with a task id that exists; `ensureWorktree` records the lane on the task
and `runCheck` defaults to it. The factory's own rules own that flow; the verification job is to
confirm the recorded state and the evidence, not to re-run the task.

**What end state proves it works.** All of these together:

- `/factory status` names the workspace and the durable store (`Durable store: ...`);
  `/factory tasks` lists one line per task with status, size, commit, role sessions, and missing
  approvals.
- The durable ledger records the size verdict, role sessions, approvals with the exact commit and
  terminal session receipt each covers, the lane, and the check result at that commit.
- The verifier approval is refused until a passing `runCheck` exists at that exact commit in the
  recorded lane; reviewer approval is the merge minimum; architecture work also needs a plan at
  `.pi/factory/plan/<id>.md` and a docs-updater approval.
- `canMerge` names what is still missing instead of returning a bare false; `mergeTask` refuses
  until the approved commit is on the recorded base, and `cleanupTask` removes the recorded lane
  only after proving the path is gone.

`/setup-factory` writes `.pi/factory.json`, wires hooks and the range-check line from
`inspectRepo`, and then sends the task-zero brief with `triggerTurn: true`. Running
`/setup-factory` a second time updates the existing factory in place. Do not drive it headless as
a smoke test in a live workspace; use the harness case or an isolated temp repo.
