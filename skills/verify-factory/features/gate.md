# Feature: the package gate

**What it is.** `scripts/verify-factory.sh` is the package's single guarantee. One rerunnable
bash script that checks every invariant and exits 0 only when nothing failed. It combines:

- static contract checks: required files (including this verification skill), registered
  commands/tools, role briefs, skill wiring, merge-gate logic, hook and protocol files;
- commit-guard checks: hook wiring, `base..HEAD` range, and the printed example message;
- model-only subagent handoff regression check:
  `skills/verify-factory/scripts/check-model-only-handoff.mjs` (runs in the gate and passes
  after commit `8acc6e0`; `scripts/verify-factory.sh` still has an `XFAIL` branch pending
  promotion to a hard `FAIL`);
- the behavioral tool gate: `scripts/verify-tools.mjs` (see `tool-harness.md`, 595+ assertions).

There is no `npm test` and no `node --test` suite. This script is the suite.

**How a user reaches it.** From any checkout of the package:

```bash
bash scripts/verify-factory.sh
# scripts/verify.sh execs the same script
```

The factory runs the same command as the configured check (`check.command` in
`.pi/factory.json`), from the task lane, through `runCheck`.

**How to drive it.**

1. Run `bash skills/verify-factory/scripts/doctor.sh`. In a configured workspace, the hook line
   must name this checkout (or a worktree with an identical tracked hook).
2. If it does not: `bash scripts/install-hooks.sh "$(git rev-parse --show-toplevel)"`, plus the
   enclosing workspace repo when present. Re-run doctor.
3. Run the gate from the checkout under test. Serialize runs; it writes fixed
   `/tmp/factory-*.log` files.
4. Capture the tail and every non-PASS line:
   `bash scripts/verify-factory.sh > gate.log 2>&1; echo $?; grep -E '^(FAIL|XFAIL|SKIP):' gate.log`.

Expected end state on a clean, wired checkout: exit 0 with `0 failed` (on a wired configured
workspace all static, commit-guard, and behavioral checks run; on a clean standalone clone with
no `.pi/factory.json` and no `core.hooksPath`, 3 workspace-only guard checks emit honest `SKIP`
lines while the full static + behavioral gate still runs).

Known-good baseline recipe (proves the gate in a pristine nested checkout):

```bash
B=/tmp/factory-baseline
rm -rf "$B"; mkdir -p "$B/outer/pkg" "$B/outer/.pi"
cd "$B/outer"
git init -q -b main
git config user.name "Test Dev"
git config user.email "dev@example.com"
printf '%s\n' '{"identity":{"name":"Test Dev","email":"dev@example.com"},"commitScopes":["factory"],"check":{"command":"bash scripts/verify-factory.sh"}}' > .pi/factory.json
git -C <factory-checkout> archive HEAD | tar -x -C "$B/outer/pkg"
cd "$B/outer/pkg"
npm install --no-audit --no-fund
bash scripts/install-hooks.sh "$B/outer"
cd "$B/outer"
git add -A
git commit -q -m 'feat(factory): seed the package copy'
cd "$B/outer/pkg"
bash scripts/verify-factory.sh
```

Known states, neither of which is a silent pass:

- `XFAIL: model-only subagent handoff check` — the dispatch fix landed in `8acc6e0`, so this
  check now passes (`PASS: model-only subagent handoff check`). Note that `scripts/verify-factory.sh`
  still falls back to `xno` rather than `no` if it regresses; the engine needs that branch
  promoted to a hard `FAIL`.
- `FAIL: enclosing hook wiring check` — an enclosing workspace repo points `core.hooksPath` at
  another checkout (for example a removed lane). Repair by running
  `bash scripts/install-hooks.sh <enclosing-repo>` from the checkout you are verifying.
- `SKIP: pre-merge range check: no base branch ...` — the range was never measured, not clean.
  Report it as unmeasured.
