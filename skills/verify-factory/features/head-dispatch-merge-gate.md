# Head dispatch and merge gate

Head dispatch builds the head prompt (scope dir, config JSON, agreed roles, plus the tool
mechanics) and merges only through the `canMerge` gate into `mergeTask`.

## Sub-features

- `head-prompt` injects scope directory, config JSON, agreed roles, and tool mechanics
  (`planVerdict`, `launchAgent`, `setStatus`, `recordApproval`, `runCheck`, `ensureWorktree`,
  `canMerge`, `mergeTask`, `cleanupTask`, `requestHuman`, `doneForNow`). `sendMessage` is not a
  tool; it is a separate messaging surface.
- `head-launch` spawns agents via `launchAgent`. One factory-owned lane per task at
  `.pi/factory/worktrees/<taskId>` on branch `factory/<taskId>`, opened only by
  `ensureWorktree`. Neither the head nor a builder runs `git worktree add`.
- `model-only-handoff` ensures that when `pi-subagents` is registered (`pi.getAllTools()`
  contains `subagent`) and nested `ctx.executeTool("subagent", ...)` fails with Pi's
  `"Tool subagent not found"` (`exposure: "model-only"`), `launchAgent` emits a direct-launch
  handoff with the role brief and explicit `skill=...` instead of misreporting `pi-subagents` as
  missing.
- `merge-gate` blocks paused, abandoned, and merged states, and also blocks a missing size
  verdict, an undispatched builder, and an unresolved blocker.
- `merge-approvals` requires reviewer and verifier approvals on the exact commit, always. There
  is no `needsVerification` switch. Architecture-sized work also needs a per-task plan and a
  docs-updater approval, and a configured `check` must have a passing `runCheck` on that commit.
  Stale approvals and blockers are rejected.
- `merge-pr` is head-owned git and gh. `gh pr create` opens the PR and the head performs the
  merge, then `mergeTask` confirms it. `mergeTask` refuses unless the approved commit is already
  an ancestor of the base branch, and `setStatus` refuses to record merged, so a status flip
  cannot stand in for a merge.

## How to get to it (user POV)

- Run `/factory` bare after `/setup-factory` succeeded, then send the request as a normal
  message. `/factory <text>` answers
  `Factory mode on. Send that as a normal message, not as a command argument.`

## Driving it with harness

Preconditions:

- Configured factory (`.pi/factory.json` present).
- Gate green: `bash scripts/verify-factory.sh` exits 0 with `0 failed` (including the behavioral
  tool gate of 629+ passing cases; 3 clean-clone skips on an unconfigured clone).

- **Dispatch.** Send the request as a normal message. The head prompt contains scope dir, config
  JSON, agreed roles, and the mechanics paragraph.
- **Subagent handoff check.** Run
  `node skills/verify-factory/scripts/check-model-only-handoff.mjs` from the repo root to verify
  that when `subagent` is registered in Pi (`exposure: "model-only"`), `launchAgent` emits a
  direct-launch handoff matching `pi-subagents` 0.90.0 (`agent="delegate"`, `async=false`,
  `cwd="<lane>"`, `options={"skill":...}`) with the lane path, commit protocol (builder),
  verification skill (verifier), and role brief, instead of misreporting `pi-subagents` as
  missing. This check also runs automatically inside `bash scripts/verify-factory.sh`.
- **Lane.** Call `ensureWorktree(taskId)`. Expect
  `Lane created for "<id>" at <scope>/.pi/factory/worktrees/<id> from <base> on branch factory/<id> (tip <sha>, event-N). Work there; runCheck defaults to it.`
  Then `git worktree list` shows the lane and `/factory tasks` shows `lane present at ...` with
  `dispatched: ...`.
- **Gate.** Call `canMerge(taskId)`. Refusals carry `(dispatched: <roles|none>)` and a
  `Next: ...` repair call, e.g. `has no size verdict (dispatched: none). Next: planVerdict(...)`
  on a fresh task, and
  `reviewer approval is stale at <old> vs <new> (dispatched: ...). Next: recordApproval(...)`
  after new commits. Confirm it also blocks paused, abandoned, merged, and unresolved blockers.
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
- A child that cannot spawn via nested `executeTool` prints the direct-launch handoff and exact
  brief text. That is the launch path working, not failing.
- Short vs full SHA canonicalization: `setStatus`, `runCheck`, `recordApproval`, and `canMerge`
  canonicalize short commit SHAs to full 40-char SHAs via `git rev-parse`, so passing a 7-char
  short SHA on `setStatus`/`recordApproval` matches `runCheck`'s full SHA without stale-approval
  loops.
- Same-turn batching race: do not batch `canMerge` in the same parallel tool-call turn as the
  final `recordApproval`; `canMerge` can execute before the approval commit lands and return a
  transient "lacks approval" refusal until called in the next turn.
