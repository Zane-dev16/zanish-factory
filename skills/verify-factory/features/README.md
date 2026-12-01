# Factory verification map

Source for proving `zanish-factory` through its Pi extension, deterministic gate, commit guard,
and optional live fixture round trip. Start isolated (temp dir per instance for live runs), run
`bash skills/verify-factory/scripts/doctor.sh`, then follow the relevant feature file.

Isolation: separate temp dirs each hold their own `.pi/factory.json`. Shared cwd does not
isolate. One writer per worktree. Use separate terminal/multiplexer panes per instance.

Proof goes to `.pi/factory/verify/<UTC-stamp>/` (gitignored by `.pi/` and excluded from
`runCheck` dirty detection) and survives cleanup.

## Features

- [The package gate](./gate.md) covers `scripts/verify-factory.sh`, expected counts, clean-clone
  skips, and tracked `XFAIL` expectations.
- [The behavioral tool harness](./tool-harness.md) covers `scripts/verify-tools.mjs` dummy-repo
  E2E execution.
- [The commit protocol](./commit-protocol.md) covers hooks, `commit-guard.mjs`, and
  `check-commits.sh` range re-validation.
- [Factory mode and task state](./factory-mode.md) covers `/factory`, durable SQLite state,
  lanes, approvals, and the merge gate.
- [Setup factory init](./setup-factory-init.md) covers directory scan, scope choice, config
  write, and update-in-place behavior.
- [Factory fallback](./factory-fallback.md) covers the no-config two-line pointer vs
  `/factory status`.
- [Head dispatch and merge gate](./head-dispatch-merge-gate.md) covers head prompt, direct
  native subagent dispatch, lanes, cold-review separation, `canMerge`, and `mergeTask`.
- [Pause versus stop and cleanup](./pause-stop-cleanup.md) covers worktree removal and state
  release.
- [Real-repo fixture](./real-repo-fixture.md) covers the optional live GitHub round trip on a
  user-supplied scratch repo (`FACTORY_VERIFY_FIXTURE=<owner>/<repo>`).
