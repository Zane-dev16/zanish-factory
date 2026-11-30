# Pause versus stop and cleanup

Pause suspends without destroying work. Stop is explicit `setStatus(taskId, "abandoned")`
followed by `cleanupTask`, which only removes the recorded lane and keeps the status. Cleanup
releases no agent handle, and turning factory mode off never touches tasks or lanes.

## Sub-features

- `pause-keep` preserves the lane and task state; pause is `setStatus(taskId, "paused")` or
  `doneForNow`, and it blocks merge only.
- `cleanup-worktree` removes the recorded lane with `git worktree remove --force`, scoped with
  `git -C <scopeDir>`. The only path validation is a non-empty check and a newline rejection, so
  an explicit path is removed wherever it points; pass one only for a legacy task.
- `cleanup-release` only removes the recorded lane and keeps the status (e.g.
  `resources released; it is still <status>. Abandonment is explicit: setStatus(taskId, "abandoned")`).
  It releases no agent handle: the behavioral gate asserts cleanup never claims one.

## How to get to it (user POV)

- Pause or clean up one task from the head session after dispatching it. Statuses are per task,
  not per run.

## Driving it with harness

Preconditions:

- Dispatched task with its own lane visible in `git worktree list` (`ensureWorktree(taskId)`).
- Herdr pane open for live runs (`herdr pane split`, `herdr agent start --kind pi` with a unique
  agent name). Requires `HERDR_ENV=1` and the `herdr` skill read first.

- **Pause.** Call `setStatus(taskId, "paused")`. Expect `Task "<id>" paused at event-N ...`;
  `git worktree list` still shows the lane, `/factory tasks` still reports `lane present`, and
  `canMerge` refuses as paused.
- **Resume.** Call `setStatus(taskId, "running")`. The lane is untouched throughout.
- **Cleanup.** Call `cleanupTask(taskId)` with no path. Expect
  `git -C <scope> worktree remove --force <lane>` to run, `git worktree list` to drop the lane,
  and the output to say
  `resources released; it is still <status>. Abandonment is explicit: setStatus(taskId, "abandoned")`.
  A merged task instead reports `merged. Resources released.` Abandonment itself is a separate
  `setStatus(taskId, "abandoned")` call.
- **Mode off is not cleanup.** `/factory stop` prints nothing about the task and leaves the lane
  in place; only `cleanupTask` removes it.
- **Proof.** Save before/after `git worktree list` and a herdr pane transcript under
  `.pi/factory/verify/<UTC-stamp>/pause-stop-cleanup/`.

## Gotchas

- Never remove a lane you did not create; cleanup only guards against empty and newline paths.
- Shared cwd shares state, so two instances in one directory interfere.
- Keep pane transcripts before closing panes; evidence survives cleanup, lanes do not.
- The abandonment line still says incomplete work stays in its worktree, but cleanup just removed
  that lane. The branch survives; the directory does not.
