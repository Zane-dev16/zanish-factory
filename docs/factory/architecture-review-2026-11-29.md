# Architecture review — durable factory engine

2026-11-29. Reviewed the architecture the durable migration produced, not the migration.

Scope: `extensions/durable/{definitions,index,store}.ts`, `extensions/factory.ts`, the gate
(`scripts/verify-factory.sh`, `scripts/verify-tools.mjs`, `scripts/commit-guard.mjs`), and the
shipped model in `docs/durable.md` vs the workspace `docs/SPEC.md`. Rebased onto `ed8ba73` (main
after `review-pony` and `followups`); the review branch carries only the commits named below.

Method: read the whole durable module, every tool body that writes or reads task state, and the
gate harness; then tried to break the new shape at its own claims (one authority per fact, an
approval is only evidence through its session, a lane is repaired not re-dispatched, every
mutation is one commit). Each finding below names the failure it can produce, not a style
preference. Five produced a failure the gate can reproduce, were fixed with a test, and are
recorded with the commit that fixes them. The rest are notes: real shape, no failure I could
tie to a change, so nothing was restructured for taste.

I did not review pi-durable internals, did not run live Pi sessions, and did not re-run the
dummy-repo acceptance. Evidence here is the code plus the deterministic harness.

## Verdict

The authority split holds. Task state is one ledger document per scope; commits, branches, and
worktrees stay in git; role verdicts are durable task outcomes; a mutation lands with its event
and its anchor change in one `conversation.commit`; a missing store fails closed with an install
line; no JSON reader, no dual write, no migration path remains. That is the migration's real
achievement and this review changes none of it.

What the move left behind is concentrated at the seams it created: the gate gained a second
checkout (the lane) that the old wiring check did not model; closing a session became a place
that could author a verdict; the gate grew a second rule for "which session counts"; the size
verdict became a one-way latch with a dead branch in its refusal; and the lane record gained a
second place to store a base. Four of the five are one-branch fixes; none needed a redesign.

## Findings, ranked by blast radius

### F1. The configured check cannot pass in a lane (fixed, `b75d946`)

Evidence, before the fix: `scripts/commit-guard.mjs:276` required
`core.hooksPath === path.join(<this checkout>, "scripts/hooks")`, and
`scripts/verify-factory.sh` runs it against `$ROOT`, the checkout containing the gate.

`core.hooksPath` is one repo-global value. Every factory task now runs in a lane — a second
worktree of the same repo — and `runCheck` defaults to that lane. In a lane the configured check
therefore failed two static checks on a clean tree ("hooks wired from the main checkout is not
the tracked hooks dir"), so `runCheck` recorded `ok:false`, and a verifier approval could never be
recorded at a commit made in a lane. The engine's own topology made its own gate unsatisfiable;
this is why the acceptance gate was always run in the main checkout.

Observed: the gate in a fresh lane at `8fcf4e7` was 152 passed, 2 failed before the fix. The
converse was observed too: a second concurrent review lane
(`/root/zanish-factory/.pi/factory/review-pony`) pointed the shared `core.hooksPath` at itself,
and the main checkout's gate then reported the same 152/2. With the content check, every checkout
is green with any byte-identical copy wired, and a genuine drift still fails.

Fix: prove the hook by content. The installed `commit-msg` must be executable, must run the
guard, and must be byte-identical to this checkout's tracked hook. An identical hook wired from
another worktree of the repo passes; a drifted or foreign copy still fails, which is a stronger
anti-tamper check than the path string it replaces. Test: a copied identical hook passes, a
one-line drift fails (`scripts/verify-tools.mjs`, hook-wiring case).

### F2. Closing a role session fabricated the verdict the gate reads (fixed, `149eb49`)

Evidence, before the fix: `extensions/durable/index.ts:161` settled every live session at merge
as `{ close: "completed", ok: true, commit: task.commit }`, and `extensions/factory.ts:2032` did
the same for a stray session cleanup found on a terminal task.

A session still live at merge never rendered a verdict. The close wrote one anyway, at the merged
commit, with `ok:true`. That is the exact value `approvalReceipt` checks, so the capture path was:
merge a task with a live reviewer session, `setStatus(task, "running")` (allowed, and
`updateTask` deliberately revives the anchor for it), then `recordApproval(reviewer, commit,
true)` — accepted, because the newest reviewer session is terminal and records this role, commit,
and `ok`. No review ran. The gate's central invariant ("an approval without a terminal session
receipt is not evidence") was satisfiable by the cleanup tool.

The old test asserted the fabricated values (`the stray session is closed at the merged
commit`), which is how it survived the migration: the behaviour was tested, only the meaning was
wrong.

Fix: a close carries the role and the close, never `commit`/`ok`. A session closed by a merge or
by cleanup is terminal and honest, and `recordApproval` on it is refused with `ok=none`. Tests:
the merge-time close and the cleanup close both assert `commit === null && ok === null`, and the
cleanup test asserts the later `recordApproval` is refused.

### F3. The gate judged an approval a later role run had superseded (fixed, `075597d`)

Evidence, before the fix: `recordApproval` closed the newest session for a role
(`extensions/factory.ts:1845`), but `canMerge` validated whichever session the ledger approval
named (`extensions/factory.ts:965`). Two rules for one question, one writer and one reader.

The ledger approval acts as an index; the session record is the truth. When the head launches a
second reviewer run and that run records no verdict — it rejected and the head did not relay it,
or it died, or the head simply stopped — the ledger still holds the first run's `ok:true`
approval naming a terminal, matching session. `canMerge` re-read that session and passed. A newer
run's silence was outvoted by an older run's receipt, which is the dual-source failure the
migration was meant to delete, now inside the gate.

Fix: `newestSessionForRole` (`extensions/durable/definitions.ts`) is the shared rule; the gate
refuses an approval whose session is not the newest for that role, after the identity checks
(kind, task, role, owner) so a borrowed or foreign receipt still gets its specific diagnosis.
Tests: the reviewer half passes, then a second reviewer launch makes the gate refuse the old
approval; two existing diagnosis tests still pin their messages.

### F4. A size verdict could not grow, and its refusal had a dead branch (fixed, `4b3eb30`)

Evidence, before the fix: `extensions/factory.ts:1260` refused any verdict change after a
builder or verifier was dispatched, and `:1262` printed
`${task.size === "architecture" ? "builder" : "builder"}` — both arms identical, the tell that the
branch was never reasoned about.

The message claimed only a shrink was refused. Both directions were. A task recorded `small`
that turns out to be a redesign could not be raised to `architecture`, so it merges under the
small rules: the plan requirement, the architecture gate, and the docs-updater receipt never
apply. The failure is a gate bypass created by the verdict's own latch.

Fix: refuse only `architecture` to `small` once build work started. Raising tightens the gate
(plan and docs approval become required), which is what the working tree already needs. Tests:
`small` grows to `architecture` after a builder dispatch, the gate reads the grown size, and the
grown verdict still cannot shrink.

### F5. Two records disagreed on the lane's base after a refused open (fixed, `faa1f8b`)

Evidence, before the fix: `extensions/factory.ts:1480` kept
`baseBranch: t.lane?.baseBranch ?? recordedBase` on every write, while the task base was pinned
only by a live open.

A refused open records a dead lane with the base the attempt asked for. The next successful open
from a different base pins `task.baseBranch` to the base git actually used, but the lane record
keeps the refused attempt's value. The ledger then holds two answers to "what is this lane based
on": `task.baseBranch` (correct, used by `mergeTask`) and `lane.baseBranch` (wrong). Blast radius
is bounded today because the merge gate reads the task base; the review and audit record is
false, and any future reader of the lane record inherits it.

Fix: a live open writes its own base; a dead record still changes nothing, so a refused attempt
cannot pin anything. Test: a failed create from `alt`, then a successful create from `main`,
asserts both records say `main`.

## Notes — real shape, no change

- **N1. `resolveScopeDir` does not discover the scope.** `extensions/durable/store.ts:50` resolves
  `cwd` and the docstring says "the directory holding .pi/factory.json, whichever form cwd took".
  It is `path.resolve`. Every tool keys the store and the human-request map by `ctx.cwd`, so a
  session rooted below the scope would open a second, empty store. Not reachable today: factory
  mode and the config are read from the same directory, so mode is off there. Keep it that way;
  do not let a tool parameter (cleanup's `worktree`, `runCheck`'s `cwd`) reach the store key.
- **N2. Two links from a session to its task, two lane pointers.** A session records
  `input.taskId` and `owner` (the anchor); the ledger records `session.lane` while the task
  records `lane.path`. Both pairs fail closed when they disagree and one of them catches a
  receipt moved between tasks. Deliberate redundancy, cheaper than trusting one link.
- **N3. The second-commit settle is an untested safety net.** In `updateTask`, a `settle` that
  also created its anchor is delivered in a second commit and its failure is swallowed. No
  current caller can reach it: a settling call (`mergeTask`, abandon, cleanup) always follows an
  earlier write that created the anchor. It is honest defensive code, but the gate does not
  exercise it. Either add a case that creates and settles a task in one call, or delete it when
  the code path has been stable for a release.
- **N4. `normalizeTask` is a compatibility reader for a store that no longer exists.** It deletes
  `dispatched`/`worktreePath` (`extensions/durable/index.ts:71`), keys only stores written by the
  intermediate migration commits (`dea44ef..b2ea29a`) can carry. There is no migration and no
  other reader. Keep while such a store exists; delete when none does, and drop the fields from
  the comment at the same time.
- **N5. The approval rule is still written twice.** `canMerge` repeats the stale-commit +
  receipt sequence per role and `missingApprovals` loops the same rule. They agree today, and the
  newest-session rule is now shared, so the duplication is thinner. Collapsing `canMerge` into a
  role table is a restructure with no failure behind it; left alone.
- **N6. A terminal status is not terminal.** `setStatus` accepts `running` after `merged`, and
  `updateTask` revives the anchor by design, but `canMerge` calls a merged task "Terminal. Next:
  open a new task." Two statements about one lifecycle. Whether resurrection is a feature is a
  product call; F2 removes its safety consequence. Left alone.
- **N7. Session-scoped memory.** `childLaunchFails` and `humanRequests` reset on restart, so a
  nested-launch probe is retried and malformed-answer counts restart. The persisted `blocker` is
  the durable half; the rest is conversation. Documented in the code, no change.
- **N8. Known limits stay known.** `safeTaskId` collisions, `/setup-factory` update re-detection,
  the 2 s receipt wait, and git's English lock wording are already in `docs/durable.md`. None is
  an architecture defect of this move; none was touched.

## Gate

`bash scripts/verify-factory.sh` in this lane (`/root/zanish-factory/.pi/factory/review-arch`):

| point | static | behavioural | failed |
| --- | --- | --- | --- |
| `8fcf4e7`, before any fix | 152 | 509 | 2 |
| after `b75d946` (F1) | 154 | 511 | 0 |
| after `149eb49` (F2) | 154 | 512 | 0 |
| after `075597d` (F3) | 154 | 515 | 0 |
| after `4b3eb30` (F4) | 154 | 518 | 0 |
| after `faa1f8b` (F5) | 154 | 523 | 0 |
| rebased onto `ed8ba73`, at `9ddd1ba` | 154 | 557 | 0 |

The two pre-fix failures were F1, not a baseline regression: at `8fcf4e7` the gate is 154/509 in
a checkout only while `core.hooksPath` names that checkout. Rows 2-6 were measured as each fix
landed on the pre-rebase branch; the rebased branch adds main's five commits and their tests, so
its tip is the row to trust. Each fix is one commit with the test that fails before it.

The rebase onto `ed8ba73` kept both sides: main's lane-id digest, receipt-timeout note, setup
re-detection, providerless gate case, and `planPath` removal, plus the five fixes here. The one
textual conflict was the size-verdict refusal message, where main had already replaced the dead
ternary with `${task.size}`; the narrowed guard makes that unambiguous, so its line is kept.

## Re-run

```bash
cd /root/zanish-factory/.pi/factory/review-arch
git log --oneline main..HEAD
bash scripts/verify-factory.sh
node scripts/verify-tools.mjs   # the same suite, one case per line
```

The lane's `node_modules` is the symlinked pi-durable set from
`/root/zanish-factory/.pi/factory/durable/node_modules`; the gate needs it and fails closed with
the install line without it.
