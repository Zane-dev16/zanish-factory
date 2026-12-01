# Real-repo fixture

Optional live round trip against `Zane-dev16/factory-verify-fixture` (private). Clone it, run a
factory task on it through the factory-owned lane, and merge only through `canMerge` into
`mergeTask`.

## Sub-features

- `fixture-clone` clones `git@github.com:Zane-dev16/factory-verify-fixture.git` to a temp dir.
- `fixture-dispatch` runs `/setup-factory` in the clone, turns factory mode on with `/factory`,
  then sends a small request as a normal message.
- `fixture-worktree` opens the task lane with `ensureWorktree(taskId)` at
  `.pi/factory/worktrees/<taskId>` on branch `factory/<taskId>`. Never run `git worktree add` by
  hand.
- `fixture-pr-merge` opens a PR with `gh pr create`, performs the merge, then confirms it with
  `mergeTask`, which refuses unless the approved commit is on the base branch.
- `fixture-gate` blocks merge on paused/abandoned/merged states and stale approvals.

## How to get to it (user POV)

- Run `/setup-factory` in a fresh clone, then send a request as a normal message after
  `/factory` turns mode on.

## Driving it with harness

Preconditions:

- `gh` authed and repo visible: `gh repo view Zane-dev16/factory-verify-fixture --json visibility`.
  Reachability needs network access to `api.github.com` and access to the private fixture repo;
  `skills/verify-factory/scripts/doctor.sh` prints
  `warn: fixture repo unreachable (offline or no auth); skipping live check` when unavailable,
  and the live part is then `verified-unreachable`, not failing.
- Gate green: `bash scripts/verify-factory.sh` exits 0 with `0 failed` (including 568+ behavioral
  assertions; 3 clean-clone skips on an unconfigured clone).

- **Clone.** Run `gh repo clone Zane-dev16/factory-verify-fixture` (SSH) into a temp dir, then
  `/setup-factory` inside it.
- **Dispatch.** Run `/factory` bare to turn mode on, then send the request as a normal message.
  `/factory <text>` only answers
  `Factory mode on. Send that as a normal message, not as a command argument.`
- **Lane.** Call `ensureWorktree(taskId)`. Expect
  `Lane created for "<id>" at <clone>/.pi/factory/worktrees/<id> from <base> on branch factory/<id>`.
  `git worktree list` and `/factory tasks` both confirm it (`/factory tasks` rows include
  `review ...` and `lane present at ...`).
- **Gate.** Call `canMerge(taskId)`. Refusals carry a `Next: ...` repair call. Confirm two-way
  cold-review enforcement: `recordReview` and `canMerge`/`mergeTask` refuse when the reviewer
  session matches the author session (`authorSessionId` or `Factory-Author-Session` commit
  trailer), and allow only once a distinct fresh reviewer session records `ok: true` at the exact
  commit WITH both passing `standards` and `spec` axes (each carrying findings/evidence).
  Confirm a single combined `ok: true` approval without axes, and an omitted `ok`, are both
  refused. Also confirm `canMerge` blocks paused, abandoned, merged, missing verdict, stale
  reviews, and blockers.
- **Merge.** Perform the merge into the base branch (avoid `gh pr merge --delete-branch` while
  the lane worktree is still checked out, because git refuses to delete a branch in use by a
  worktree; let `cleanupTask` delete the local and remote branches instead), pull the base
  branch, then call `mergeTask(taskId)`. It refuses while the commit is not on the base branch
  and returns `meets the merge gate at <sha>` once it is.
- **Cleanup.** After `mergeTask` (same-turn `mergeTask` + `cleanupTask` is serialised per scope;
  reverse-order `cleanupTask` before `mergeTask` refuses cleanly without partial removal), call
  `cleanupTask(taskId)` with no path. Confirm `git worktree list` drops the lane, `git branch -a`
  drops `factory/<id>` and `remotes/origin/factory/<id>`, and `git ls-remote origin` no longer
  lists `refs/heads/factory/<id>`.
- **Zero-supervisor-trip & tool-count check.** Inspect the captured head and reviewer JSONL traces
  to verify 0 `contact_supervisor` / supervisor calls and 0 phantom factory tool calls in the
  reviewer session, and record the head tool-call count between the last build commit and merge.
- **Proof.** Save clone log, the repo's own test output, `git worktree list`, `/factory tasks`,
  `gh pr status`, `git ls-remote origin`, and gate output under
  `.pi/factory/verify/<UTC-stamp>/real-repo-fixture/`.

## Gotchas

- One writer per lane only; shared worktrees conflict.
- Network or auth failure (or lack of access to the private fixture repo) skips the live part;
  the static and behavioral gate still proves the engine logic.
- Never merge on a red `verify-factory.sh`.
