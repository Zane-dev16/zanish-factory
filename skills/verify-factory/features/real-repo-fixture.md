# Real-repo fixture

Optional live GitHub round trip against any scratch repository you own. Clone it, run a factory
task on it through the factory-owned lane, open and merge a PR, and confirm cleanup.

## Requirements for the fixture repo

Supply any throwaway GitHub repository you own via `FIXTURE_REPO=<owner>/<repo>` (or
`FACTORY_VERIFY_FIXTURE=<owner>/<repo>` for `doctor.sh`). The repo needs:

- a `README.md` and at least one directory (so repo inspection sees real structure);
- a default branch (`main` or `master`) you can open PRs against;
- `gh` authenticated (`gh auth status`) with push and PR-merge rights on `$FIXTURE_REPO`.

## Sub-features

- `fixture-clone` clones `$FIXTURE_REPO` into a fresh temp dir.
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

- Export your scratch repo slug:
  ```bash
  export FIXTURE_REPO="<owner>/<repo>"
  ```
- `gh` installed, authenticated, and able to see the repo:
  ```bash
  gh auth status
  gh repo view "$FIXTURE_REPO" --json nameWithOwner,visibility,defaultBranchRef
  ```
  `skills/verify-factory/scripts/doctor.sh "$FIXTURE_REPO"` (or with
  `FACTORY_VERIFY_FIXTURE="$FIXTURE_REPO"`) checks this automatically and warns cleanly when
  `gh` is absent, unauthenticated, or offline; in that case the live part is
  `verified-unreachable`, not failing.
- Gate green: `bash scripts/verify-factory.sh` exits 0 with `0 failed`.

Steps:

- **Clone.** Clone `$FIXTURE_REPO` into a temp dir and initialize the factory inside it:
  ```bash
  TMP_FIXTURE="$(mktemp -d /tmp/factory-fixture-XXXXXX)"
  gh repo clone "$FIXTURE_REPO" "$TMP_FIXTURE/repo"
  cd "$TMP_FIXTURE/repo"
  ```
  Then run `/setup-factory` inside `$TMP_FIXTURE/repo`.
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
- **Merge.** Open a PR with `gh pr create --repo "$FIXTURE_REPO" ...` (or from the lane checkout),
  then merge into the base branch without `--delete-branch` (e.g.
  `gh pr merge <N> --repo "$FIXTURE_REPO" --merge`) — avoid `--delete-branch` while the lane
  worktree is still checked out, because git refuses to delete a branch in use by a worktree; let
  `cleanupTask` delete the local and remote branches instead. Pull the base branch, then call
  `mergeTask(taskId)`. It refuses while the commit is not on the base branch and returns
  `meets the merge gate at <sha>` once it is.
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
  `.pi/factory/verify/<UTC-stamp>/real-repo-fixture/`. Remove `$TMP_FIXTURE` after archiving proof.

## Gotchas

- One writer per lane only; shared worktrees conflict.
- Network, auth failure, or missing `gh` skips the live part; the static and behavioral gate still
  proves the engine logic.
- Never merge on a red `verify-factory.sh`.
