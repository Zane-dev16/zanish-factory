# Feature: the behavioral tool harness

**What it is.** `scripts/verify-tools.mjs` is the deterministic dummy-repo E2E used by factory
tasks. It copies `extensions/factory.ts`, `agents/`, `skills/commit-protocol`, and `scripts/`
into a temp sandbox, imports the extension with a stub Pi API, and calls the real tool handlers
with a stub `ctx`. No model, no network. 568+ assertions cover the merge gate, short/full SHA
canonicalization, two-axis cold review (both pass, standards-fail/spec-pass, spec-fail/standards-
pass, combined-only refusal, empty-findings refusal, ledger forgery, and per-axis `/factory tasks`
output), cold-review session separation, per-scope durable store serialisation
(same-turn parallel `recordReview`+`canMerge` and `mergeTask`+`cleanupTask`, plus reverse-order
clean refusal), plans, lanes, checks, mode injection, setup/update, remote branch cleanup, and
the commit guard against real temp git repos.

The gate runs it; you can run it alone for faster feedback on an extension change.

**How a user reaches it.** As the last section of `bash scripts/verify-factory.sh`, or directly:

```bash
node scripts/verify-tools.mjs
```

**How to drive it.**

```bash
cd <checkout-under-test>
node scripts/verify-tools.mjs > /tmp/verify-tools.out 2>&1; echo "EXIT:$?"
tail -n 2 /tmp/verify-tools.out
grep -E '^# case|^FAIL' /tmp/verify-tools.out
```

Knobs:

- `KEEP_ARTIFACTS=1` — keep the `/tmp/factory-tools-*` and `/tmp/factory-guard-*` sandboxes
  instead of deleting them on success.
- `FACTORY_GATE_NESTED=1` — skip the cases that spawn the whole gate, so a run inside the gate
  cannot respawn itself.
- `FACTORY_HOST_MODULES=<dir>` — where to find `typebox` for the sandbox symlink; defaults to
  `<pkg>/node_modules`, then `${PI_CODING_AGENT_DIR:-~/.pi/agent}/npm/node_modules`, then
  `~/.pi/agent/npm/node_modules`.

Failing runs print every artifact path and leave the sandboxes in place.

**What end state proves it works.** Last line `N passed, 0 failed` (568+ assertions) and exit 0,
with the artifact dirs removed (or listed because `KEEP_ARTIFACTS=1` was set).

On a self-hosted package checkout the harness excludes `.pi` from its temp copies, so a
self-hosted checkout passes cleanly just like a lane or fresh clone.
