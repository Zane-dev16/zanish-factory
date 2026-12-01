# Head dispatch and merge gate

Head dispatch builds the head prompt (scope dir, config JSON, agreed roles, plus the tool
mechanics) and merges only through the `canMerge` gate into `mergeTask`.

## Sub-features

- `head-prompt` injects scope directory, config JSON, agreed roles, direct native `subagent`
  dispatch (`agent="delegate"`, `cwd=<lane>`, explicit `options.skill`), and tool mechanics
  (`planVerdict`, `setStatus`, `recordReview`, `runCheck`, `ensureWorktree`, `canMerge`,
  `mergeTask`, `cleanupTask`, `requestHuman`, `doneForNow`). `sendMessage` is not a tool.
- `head-launch` dispatches workers and cold reviewers directly via native Pi `subagent`. One
  factory-owned lane per task at `.pi/factory/worktrees/<taskId>` on branch `factory/<taskId>`,
  opened only by `ensureWorktree`. Neither the head nor a worker runs `git worktree add`.
- `merge-gate` blocks paused, abandoned, and merged states, missing size verdicts, missing
  per-task plans on `architecture`, missing/stale/failing `runCheck`, unresolved blockers, and
  missing, stale, failing, or author-session `recordReview` verdicts.
- `cold-review` requires a `recordReview` verdict on the exact candidate commit from a fresh
  reviewer session strictly distinct from the author session (`authorSessionId` or commit
  `Factory-Author-Session` trailer). The cold reviewer executes both the project's `verify-<app>`
  skill and unmerged Standards/Spec review, returning separate `### STANDARDS` (findings cite
  `file:line`), `### SPEC` (findings cite the requirement), and `### VERIFY` sections plus a
  per-axis `VERDICT`. The verdict must carry both axes with findings; a pass on one axis and a
  fail on the other is stored as a rejection, and a combined approval without axes is refused.
  The overall `VERDICT` must be `PASS` (Verify included), so `VERIFY: FAIL` with both axes
  passing is recorded with `ok: false` and still blocks the gate.
- `merge-pr` is head-owned git and gh. `gh pr create` opens the PR and the head performs the
  merge without `--delete-branch` (the lane worktree is still checked out, so `--delete-branch`
  makes git exit 1 and breaks chained `&& git pull`), updates the base branch, then calls
  `mergeTask` to confirm reachability. `cleanupTask` then removes the worktree first and deletes
  both the local and `origin` remote lane branches. Durable store work is serialised per scope
  (`runInScope`), so same-turn `recordReview` + `canMerge` or `mergeTask` + `cleanupTask` observe
  earlier mutations in arrival order (and reverse-order `cleanupTask` before `mergeTask` refuses
  cleanly without removing anything).
  `mergeTask` refuses unless the approved commit is already an ancestor of the base branch, and
  `setStatus` refuses to record merged, so a status flip cannot stand in for a merge.

## How to get to it (user POV)

- Run `/factory` bare after `/setup-factory` succeeded, then send the request as a normal
  message. `/factory <text>` answers
  `Factory mode on. Send that as a normal message, not as a command argument.`

## Driving it with harness

Preconditions:

- Configured factory (`.pi/factory.json` present).
- Gate green: `bash scripts/verify-factory.sh` exits 0 with `0 failed` (including the behavioral
  tool gate of 568+ passing assertions; 3 clean-clone skips on an unconfigured clone).

- **Dispatch.** Send the request as a normal message. The head prompt contains scope dir, config
  JSON, agreed roles, direct native `subagent` dispatch (`agent="delegate"`, `async=false`,
  `cwd=<lane>`, explicit `options.skill`), and the mechanics paragraph.
- **Lane.** Call `ensureWorktree(taskId)`. Expect
  `Lane created for "<id>" at <scope>/.pi/factory/worktrees/<id> from <base> on branch factory/<id> (tip <sha>, event-N). Work there; runCheck defaults to it.`
  Then `git worktree list` shows the lane and `/factory tasks` shows `lane present at ...`.
- **Gate.** Call `canMerge(taskId)`. Refusals carry a `Next: ...` repair call, e.g.
  `has no size verdict. Next: planVerdict(...)` on a fresh task,
  `cold review verdict is stale at <old> vs <new>` after new commits,
  `lacks separate Standards and Spec axis verdicts` for a legacy/combined-only review, and
  `failed cold review on STANDARDS (STANDARDS: FAIL, SPEC: PASS)` / `... on SPEC
  (STANDARDS: PASS, SPEC: FAIL)` for a one-axis failure. `recordReview` refuses a combined
  `ok: true` without both axes, and records `ok: false` when the caller passes `ok: true` but an
  axis failed or the reviewer's overall `VERDICT` is `FAIL` (e.g. `VERIFY: FAIL` with both axes
  passing). Confirm it also blocks paused, abandoned, merged, and unresolved blockers.
- **Merge.** Perform the git/gh merge yourself, then call `mergeTask(taskId)`. Before the commit
  reaches the base branch it refuses with
  `Refused: <sha> is not on <base>. Merge it there first...`; after, it returns
  `meets the merge gate at <sha>` with ok true.
- **Proof.** Save head-prompt transcript, `git worktree list`, `/factory tasks`, `gh pr status`,
  and gate output under `.pi/factory/verify/<UTC-stamp>/head-dispatch-merge-gate/`.

## Gotchas

- Shared worktrees conflict; one writer per lane only.
- Approving the wrong commit never satisfies the gate.
- `gh` needs auth and a clean gate; do not merge on a red `verify-factory.sh`.
- Short vs full SHA canonicalization: `setStatus`, `runCheck`, `recordReview`, and `canMerge`
  canonicalize short commit SHAs to full 40-char SHAs via `git rev-parse`, so passing a 7-char
  short SHA on `setStatus`/`recordReview` matches `runCheck`'s full SHA without stale-review
  loops.
- Same-turn batching serialisation: durable store work is serialised per scope (`runInScope`), so
  same-turn parallel `recordReview` + `canMerge` sees the committed cold review and same-turn
  parallel `mergeTask` + `cleanupTask` sees `merged` and deletes local + remote lane branches. If
  `cleanupTask` is emitted *before* `mergeTask` while the task is unmerged and the commit already
  meets the gate on base, `cleanupTask` refuses cleanly (`Refused: task ... is still ...`) leaving
  worktree and branch intact until `cleanupTask` runs after `mergeTask`.
- `delegate` tool allowlist: `pi-subagents`'s `delegate` agent only gets built-in tools
  (`read`, `grep`, `find`, `ls`, `bash`, `edit`, `write`, `contact_supervisor`), not factory
  extension tools (`recordReview`). The reviewer brief asks the child to return, in one final
  message, separate `### STANDARDS` (findings cite `file:line`), `### SPEC` (findings cite the
  requirement), and `### VERIFY` sections plus a structured per-axis `VERDICT` (PASS/FAIL, exact
  commit SHA) rather than calling `recordReview`. After the child returns, the head calls
  `recordReview(taskId, commit, ok: verdict === "PASS" && standards.ok && spec.ok,
  reviewerSessionId, standards, spec, summary)` using the child run/session id from the
  `subagent` dispatch result (`details.runId` / `details.results[0].sessionFile`), not
  self-reported text from the child's reply, avoiding a `contact_supervisor` round trip (0
  supervisor calls expected). A single combined "looks fine" verdict is refused; both axes must
  pass, and the overall `VERDICT` must be `PASS` (Verify included), so `VERIFY: FAIL` with both
  axes passing is recorded with `ok: false`. Note: `pi-subagents` returns `Mission: <missionId> (completed)` in
  tool text while `details.runId` and `details.results[0].sessionFile` live in tool `details`;
  verify the recorded `reviewerSessionId` comes from dispatch metadata and never equals the
  builder's `authorSessionId`.
