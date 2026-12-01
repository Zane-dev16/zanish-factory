# Feature: factory mode, task state, and the merge gate

**What it is.** The extension's user surface: `/factory` toggles mode (`on | off | status |
tasks`); `/setup-factory` creates or updates the workspace config; the tools move a task through
`planVerdict`, `ensureWorktree`, `runCheck`, `recordReview`, `canMerge`, `mergeTask`,
`cleanupTask`, with `setStatus`, `requestHuman`, and `doneForNow` alongside.

State lives in the workspace, not the package:

- `.pi/factory.json` — scope, agreed roles, identity, commit scopes, configured check.
- `.pi/factory/durable/factory.sqlite` — task state (status, size, commit, authorSessionId, cold
  review verdict with reviewerSessionId plus separate standards/spec axes, check, lane, events);
  WAL sidecars. The old per-task JSON and markdown files are inert; the engine writes neither.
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
# <id>: <status>, <size>, <commit>, review <ok|fail|none>@<sha> (<standards=PASS|FAIL>, <spec=PASS|FAIL>, <reviewerSessionId>), missing: <requirements>|closed, lane present/missing/removed ...
```

Factory messages go to stderr in print mode; keep stderr and take the tail line. Bare `/factory`
in a configured workspace toggles mode; only use it in an unconfigured temp dir, where it prints
`No factory found in this directory.` and writes nothing factory-owned (other optional Pi
extensions installed on your host may still write their own probe/log directories in the cwd).

**How to drive the tool surface.** Use `scripts/verify-tools.mjs`; it calls the real handlers
against dummy repos. Useful cases to grep:

```bash
node scripts/verify-tools.mjs > /tmp/tools.out 2>&1
grep -E 'cold review|merge gate|cleanupTask|setup-factory records' /tmp/tools.out
```

Drive a real lane only with a task id that exists; `ensureWorktree` records the lane on the task
and `runCheck` defaults to it. The factory's own rules own that flow; the verification job is to
confirm the recorded state and the evidence, not to re-run the task.

**What end state proves it works.** All of these together:

- `/factory status` names the workspace and the durable store (`Durable store: ...`);
  `/factory tasks` lists one line per task with status, size, commit, cold review status, and
  missing gate requirements.
- The durable ledger records the size verdict, author session id, cold review verdict (exact
  commit + distinct `reviewerSessionId` + separate `standards` and `spec` axes with findings), lane,
  and check result at that commit. `/factory tasks` shows `standards=PASS|FAIL` and
  `spec=PASS|FAIL` when the axes are present and falls back cleanly for legacy verdicts.
- `recordReview` refuses an approving verdict that lacks either axis or has empty findings; a
  single combined `ok: true` is not enough, and a pass on one axis with a fail on the other is
  stored as a rejection that `canMerge` names (`failed cold review on STANDARDS (STANDARDS: FAIL,
  SPEC: PASS)`). `ok: true` is also refused when the reviewer session matches the author session
  or when a configured `check` has no passing `runCheck` at that exact commit; architecture work
  also needs a plan at `.pi/factory/plan/<id>.md`.
- `canMerge` names what is still missing instead of returning a bare false; `mergeTask` refuses
  until the approved commit is on the recorded base, and `cleanupTask` removes the recorded lane
  only after proving the path is gone.

`/setup-factory` writes `.pi/factory.json`, wires hooks and the range-check line from
`inspectRepo`, and then sends the task-zero brief with `triggerTurn: true`. Running
`/setup-factory` a second time updates the existing factory in place. Do not drive it headless as
a smoke test in a live workspace; use the harness case or an isolated temp repo.
