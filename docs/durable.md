# Durable factory engine

The factory keeps task state in `@earendil-works/pi-durable` 1.6.0. This document is the shipped
model for operators and verifiers; the package gate and the acceptance evidence are the proof.

## Authority split

One authority per fact:

| Fact | Authority | Notes |
| --- | --- | --- |
| Task lifecycle, size, author session, cold review verdict, check, lane, events | `<scope>/.pi/factory/durable/factory.sqlite` (WAL sidecars) | One pi-durable ledger per scope. Written only by the factory tools. |
| Commits, branches, worktrees, base-branch ancestry | git | `mergeTask` confirms the approved SHA is on the recorded base; `ensureWorktree` reads the branch tip; `cleanupTask` proves the worktree is gone. |
| Model turns and chat | Pi sessions | The durable `Harness` is opened with a providerless `createModels()` (empty catalog) and never generates. |
| Writes to the ledger | Factory tools only | No agent writes task state by hand; there is no JSON, markdown, or dual-write fallback. |

Mapping: the **head** is the scope ledger conversation; a **lane** is the task's one `lane`
record (path, branch, base, tip, state); each task owns one `factory.task` anchor. Worker and
cold-reviewer runs execute directly via native Pi `subagent` (`agent="delegate"`, `cwd=<lane>`,
explicit `options.skill`) with no fake-nesting `factory.role` state machine.

## Task state

- Store: `<scope>/.pi/factory/durable/factory.sqlite` (plus `-wal`/`-shm`). Created on first
  factory call; `/setup-factory` ignores `.pi/` through the repository's `.git/info/exclude`
  (and this package ignores `.pi/` too), so factory state and evidence stay out of git commits
  without dirtying the tracked `.gitignore`.
- The engine writes no per-task markdown log. `setStatus` pause/resume reads the last 20 ledger
  events plus `git log --oneline -5`.
- The pre-rebase per-task JSON path is no longer read or written. There is no migration, no
  compatibility reader, and no dual write. Old files left in a checkout are inert and safe to
  delete; `/factory tasks` reads only the durable store.

## Cold review and the merge gate

- The head dispatches workers and cold reviewers directly with Pi's native `subagent` tool
  (`agent="delegate"`, `async=false`, `cwd=<lane>`, explicit `options.skill`). `launchAgent`,
  `recordApproval`, `approvalReceipt`, and the sleeping `factory.role` session state machine were
  deleted because `pi-subagents` marks `subagent` model-only and head-issued receipts only proved
  tool-call order, not independent review.
- `setStatus` records the candidate commit and its `authorSessionId` (explicitly, from the
  commit's `Factory-Author-Session` trailer, or from the caller's session).
- `recordReview(taskId, commit, ok, reviewerSessionId?, standards?, spec?, summary?)` is called by
  the head after the cold gatekeeper returns its structured `VERDICT` (covering real-artifact
  verification via `.pi/skills/verify-<app>/SKILL.md` plus unmerged Standards and Spec diff
  passes), because `pi-subagents`'s `delegate` agent exposes built-in tools only and has no
  factory extension tools. The head passes the child run/session id from the `subagent` dispatch
  result (`details.runId` / `details.results[0].sessionFile`), not self-reported text from the
  child's reply. `recordReview` refuses any verdict whose `reviewerSessionId` matches the author
  session or is missing. Approval requires both axis verdicts: `standards` (repo conventions,
  cited by `file:line`) and `spec` (the task as written, cited by requirement), each with
  non-empty findings/evidence. The head passes `ok: verdict === "PASS" && standards.ok &&
  spec.ok` (the overall `VERDICT` is `PASS` only when `VERIFY` also passes). `ok` is required: an
  omitted or non-boolean `ok` is refused and records nothing, so a missing combined verdict never
  derives approval. `recordReview` preserves an explicit `ok: false`, so a pass on one axis never
  approves, a `VERIFY: FAIL` with both axes passing still stores a rejection, and a single
  combined "looks fine" without axes is refused. A bare `ok: false` rejection without axes is
  still recorded.
  When the scope configures a `check`, approval also requires a passing clean-tree `runCheck` at
  that exact commit. The stored summary keeps `### STANDARDS (PASS|FAIL)` and `### SPEC
  (PASS|FAIL)` as separate sections, with any extra summary under `### SUMMARY`. Each axis body
  is capped individually (800 chars for findings, 400 for the extra summary) before joining, so
  both headings always survive the 2000-char stored limit.
- `canMerge` enforces: size verdict (plus per-task plan for `architecture`), passing `runCheck`
  at the exact commit when configured, and a passing two-axis cold review whose
  `reviewerSessionId` is strictly distinct from both the task's `authorSessionId` and any
  `Factory-Author-Session` trailer on the commit. A verdict with missing axes never approves,
  including reviews stored before the two-axis gate; a failing axis is named in the refusal
  (`failed cold review on STANDARDS (STANDARDS: FAIL, SPEC: PASS)`). If no separate author
  session is recorded, `canMerge` fails closed when `reviewerSessionId` matches the calling
  session.
- `merged` and `abandoned` settle the task's `factory.task` anchor; `paused` leaves it live.

## Commit scopes (`commitScopes`)

The factory's `commit-msg` hook (`scripts/commit-guard.mjs`) enforces Conventional Commits
(`type(scope): summary`) with a required scope matching `[a-z-]+`:

- **Repos with conventional history:** `/setup-factory` reads recent commit subjects and records
  the observed scopes in `<scope>/.pi/factory.json` as `"commitScopes": [...]`.
- **Fresh repos with no conventional history:** `/setup-factory` bootstraps a starter set from
  `package.json`'s unscoped `name` (or the repository directory name, falling back to `app`) plus
  `docs` and `chore` (and prompts for custom scopes in interactive UI), so a new project can use
  its own scope on the very first commit instead of inheriting the factory's own default set
  (`factory`, `docs`, `agents`, `skills`).
- **Changing scopes:** edit `"commitScopes"` in `<scope>/.pi/factory.json` at any time. The
  guard reads it live on the next commit.

## Lanes

- One `lane` record per task: path, branch, base branch/commit, last observed tip, and state
  (`live`, `dead`, `removed`). The base is recorded on the first successful open and never
  silently changed.
- `ensureWorktree` probes git rather than trusting a directory. A live worktree on the expected
  branch is refreshed. A missing lane with an existing branch is recorded `dead` and resumed at
  the branch tip with a plain `git worktree add <lane> <branch>`: no `-B`, no force. Only the
  lane's own stale registration is pruned. A stale directory, wrong branch, foreign repository,
  or branch checked out elsewhere is recorded dead and refused untouched.
- `runCheck` refuses a missing, dead, wrong-branch, or foreign lane instead of measuring the
  scope directory.
- `cleanupTask` records the final tip, prunes, and records `removed` only when the path is
  actually gone. For a merged task, it also deletes any surviving local or `origin` remote lane
  branch (and prunes any stale remote-tracking ref), while non-merged tasks keep their branches.
  A survivor is recorded `dead` and reported as incomplete. Status is preserved.
- `mergeTask` uses the recorded base unless an explicit base is passed (a conflicting base is
  refused), verifies the commit is on it, records the merge event, and flips the status.

## Install and pin

- Run `npm install` in the package checkout. If pi-durable is missing, every tool fails closed
  with the install line (`npm install @earendil-works/pi-durable@1.6.0`) and nothing falls back
  to another store.
- `package.json` pins `@earendil-works/pi-durable` **1.6.0**. This build used the vendored 1.6.0
  tree because the registry was unreachable at build time; the registry was not verified, and
  there is no lockfile. 1.6.1 is published but unverified here. Bump the pin manually after
  reading pi-durable's CHANGELOG Breaking Changes and rerunning the gate; never auto-update.
- The providerless harness is proven in three places: `scripts/durable-probe.mjs`, the verifier
  probes, and the gate's own behavioural suite. `scripts/verify-factory.sh` runs the static
  greps, the commit-guard hook, range, and example checks for the package and the enclosing
  repo, and the behavioural suite `scripts/verify-tools.mjs`. The providerless proof lives in
  that suite, not the greps, because it must open the real store and drive the tools, which a
  grep cannot do: the suite opens the store for a temp scope, asserts the opened runtime's model
  catalog has zero providers and zero models, then drives `planVerdict` and `canMerge` with
  provider env stripped: the verdict records the size and the gate refuses for the documented
  missing approval.

## Acceptance (2026-11-28)

Two full dummy-repo E2Es from clean, then one real task, all on the new engine. The dummy runs
loaded the rebase checkout with `pi -e <rebase>/extensions/factory.ts` and used top-level
builder/verifier/reviewer processes because the nested subagent path is unavailable.

- **Run 1, `/tmp/durable-acc1`:** setup `951f8c2`, task zero generated `verify-greet`, builder
  `87759dc`, verifier VERIFIED, `runCheck` clean at the exact commit, reviewer APPROVE,
  `canMerge`, fast-forward to `main`, `mergeTask`, `cleanupTask`; `./test.sh` 4 PASS.
- **Run 2, `/tmp/durable-acc2`:** setup `2c027a6`, builder `607f975`, verifier VERIFIED,
  `runCheck` clean, reviewer APPROVE, fast-forward, `mergeTask` (recorded base `main`),
  `cleanupTask`; `./test.sh` 5 PASS.
- **Real task `durable-lane-repair`:** `65c6342` + `a167f1c` on `factory/durable-rebase`; gate
  **154 static / 509 behavioral**, verifier VERIFIED, reviewer APPROVE, `mergeTask` with no
  explicit base (used the recorded `factory/durable-rebase`), lane cleaned. It fixed the
  `durable-gates` prune/hint Lows, added failure-branch tests, named non-role receipts, and
  fixed the false “no branch was touched” create refusal.

Evidence: `.pi/factory/evidence/durable-acceptance-20261128/` (dummy setup/task/verifier/reviewer
logs, run 1 flat and run 2 under `acc2/`); `.pi/factory/evidence/durable-gates-*`,
`durable-gates-reverify-*`, `durable-lane-repair-verify/`, and `durable-lane-repair-review/`.
The evidence tree is untracked by design.

## Old-path removal

The old JSON/latch engine was deleted only after both dummy runs and the real task passed:

- Package `main` was fast-forwarded `d2dc4c0..a167f1c`; the old engine is gone from the current
  tree (history keeps it).
- Workspace `master` moved the gitlink to `a167f1c` in `20404a5`.
- The obsolete wrapper lanes were removed, never merged: worktrees and branches
  `factory/durable-layer` (workspace) and `factory/durable-layer-pkg` (nested package).
- No push was performed. The old per-task JSON files left in a checkout are inert; the active
  store is the durable one.

## Known limits

- `/setup-factory` update mode never overwrites a recorded check; when the recorded
  `check.command` is missing it re-inspects the repo and records a newly added `scripts/prove.sh`
  (or a `package.json` test script), wiring the range check exactly as a fresh setup does.
- Cold review separation relies on session identity (`ctx.sessionManager.getSessionId()`,
  `Factory-Author-Session` commit trailers, and `authorSessionId`/`reviewerSessionId`). Because
  `delegate` has no factory tools, the head calls `recordReview` using the child run/session id
  from the `subagent` dispatch result (never self-reported text); missing or author-matching
  session ids fail closed.
- The locked-worktree refusal hint depends on git's English wording; older git gets the truthful
  generic fallback.
- Lane paths and branches derive from the task id, sanitized to `[A-Za-z0-9_-]`. An id that
  sanitization changed or truncated carries a stable 8-hex FNV-1a suffix of the original id, so
  `a/b` and `a?b` still get distinct lanes. The residual: a clean id keeps its unsuffixed lane
  and branch, so a clean id byte-equal to another id's derived name (e.g. `a_b-1ab552d1`) still
  shares that lane, and the digest is only 32-bit.
