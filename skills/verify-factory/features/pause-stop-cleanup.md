# Pause versus stop and cleanup

Pause suspends without destroying work. Stop is explicit `setStatus(taskId, "abandoned")`
followed by `cleanupTask`, which removes the recorded lane and keeps the status. For merged
tasks, `cleanupTask` also deletes the surviving local lane branch and `origin` remote lane
branch; non-merged (abandoned/paused/running) tasks keep their branches to preserve unmerged
work. Cleanup releases no agent handle, and turning factory mode off never touches tasks or
lanes.

## Sub-features

- `pause-keep` preserves the lane and task state; pause is `setStatus(taskId, "paused")` or
  `doneForNow`, and it blocks merge only.
- `cleanup-worktree` removes the recorded lane with `git worktree remove --force`, scoped with
  `git -C <scopeDir>`, and prunes stale worktree registrations. For merged tasks it also deletes
  the local branch (`git branch -D factory/<taskId>`) and any surviving remote branch on `origin`
  (`git push origin --delete refs/heads/factory/<taskId>` plus `update-ref -d` for the tracking
  ref). The only path validation is a non-empty check and a newline rejection, so an explicit path
  is removed wherever it points; pass one only for a legacy task.
- `cleanup-release` removes the recorded lane (plus local and remote lane branches for merged
  tasks) and keeps the status (e.g.
  `resources released; it is still <status>. Abandonment is explicit: setStatus(taskId, "abandoned")`).
  It releases no agent handle: the behavioral gate asserts cleanup never claims one.

## How to get to it (user POV)

- Pause or clean up one task from the head session after dispatching it. Statuses are per task,
  not per run.

## Driving it with harness

Preconditions:

- Dispatched task with its own lane visible in `git worktree list` (`ensureWorktree(taskId)`).
- An interactive Pi session (plain terminal or a dedicated multiplexer pane such as `tmux`;
  when running under optional `herdr` with `HERDR_ENV=1`, start a uniquely named pane).

- **Pause.** Call `setStatus(taskId, "paused")`. Expect `Task "<id>" paused at event-N ...`;
  `git worktree list` still shows the lane, `/factory tasks` still reports `lane present`, and
  `canMerge` refuses as paused.
- **Resume.** Call `setStatus(taskId, "running")`. The lane is untouched throughout.
- **Cleanup.** After `mergeTask` (the head merges PRs without `--delete-branch` while the lane
  worktree is checked out so `git` never fails deleting an in-use branch), call
  `cleanupTask(taskId)` with no path. Same-turn `mergeTask` + `cleanupTask` is serialised per
  scope so `cleanupTask` observes `merged`; calling `cleanupTask` before `mergeTask` on a
  gate-ready commit already on base refuses cleanly (`Refused: ...`) without removing anything.
  Expect `git -C <scope> worktree remove --force <lane>` to run first, `git worktree list` to drop
  the lane, and the output to say
  `resources released; it is still <status>. Abandonment is explicit: setStatus(taskId, "abandoned")`.
  A merged task instead reports `Deleted branch factory/<id> ... Deleted remote branch
  origin/factory/<id>. Task "<id>" merged. Resources released.` (and `git ls-remote origin` no
  longer lists `refs/heads/factory/<id>`). Abandonment itself is a separate
  `setStatus(taskId, "abandoned")` call, and abandoned tasks intentionally keep their local
  branch so unmerged work is not destroyed.
- **Mode off is not cleanup.** `/factory stop` prints nothing about the task and leaves the lane
  in place; only `cleanupTask` removes it.
- **Proof.** Save before/after `git worktree list` and the terminal/session transcript under
  `.pi/factory/verify/<UTC-stamp>/pause-stop-cleanup/`.

## Gotchas

- Never remove a lane you did not create; cleanup only guards against empty and newline paths.
- Shared cwd shares state, so two instances in one directory interfere.
- Keep pane transcripts before closing panes; evidence survives cleanup, lanes do not.
- The abandonment line still says incomplete work stays in its worktree, but cleanup just removed
  that lane. The branch survives; the directory does not.
