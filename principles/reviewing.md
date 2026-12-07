# Reviewing Principles (Cold Two-Axis Review)

Run reviews in a **cold context** that did not author the diff. Review along two explicit axes—never merge them into one vague impression—plus live verification when applicable.

## Axis 1 — Standards (`git diff <base>...<sha>`)
Does the diff conform to the repo’s documented coding standards and our building craft?

**Blocking vs Advisory:** Any hard-check breach or explicit documented repo-standard violation fails Standards immediately. Fowler code smells are advisory labelled judgement calls unless severe or explicitly forbidden by repo standards.

**Hard checks (cite `file:line` for every finding):**
- **No comments violation:** Narrating comments, commented-out code, stray TODOs, or workaround-rationalizing comments explaining away a defect instead of fixing it.
- **Commit protocol:** Conventional subject, declared scope, recorded identity, no bypassed hooks. When command execution is available, verify mechanically via `bash "<pkg>/scripts/check-commits.sh" "<repo>"` or `node "<pkg>/scripts/commit-guard.mjs" --range <base>..HEAD "<repo>"` instead of eyeballing commit headers.
- **No dead code:** Unused exports, leftover scaffolding, unreferenced helpers, or speculative abstractions.
- **Tests for behavior:** Behavior changes carry tests that fail without the change.
- **No prose where a check belongs:** Rules that belong in a test, type, linter, or hook should be enforced there, not in comments or docs.
- **Named shapes & depth:** Reuses existing domain shapes and deep modules instead of re-inventing scattered conditionals or shallow pass-throughs.

**Code smell baseline (Fowler — advisory judgement calls; documented repo standards override):**
Skip anything automated tooling already enforces. Flag as labelled judgement calls with hunk citations:
- **Mysterious Name** — identifier doesn’t reveal what it holds or does.
- **Duplicated Code** — same logic shape repeated across hunks/files.
- **Long Function / Large Module** — hard to summarize in one sentence; mixes unrelated responsibilities.
- **Long Parameter List / Data Clumps** — same group of fields passed together repeatedly without a named object.
- **Mutable Global State** — shared mutable state mutated across files/functions.
- **Divergent Change / Shotgun Surgery** — one module changes for unrelated reasons, or one change scatters across many files.
- **Feature Envy** — function reaches into another object’s internals more than its own.
- **Primitive Obsession** — raw strings/numbers where a named type, enum, or union belongs.
- **Repeated Switches** — same discriminant switched on in multiple places.
- **Speculative Generality** — unused parameters, single-caller wrappers, hypothetical hooks.
- **Message Chains** — `a.b().c().d()` coupling caller to object graph.
- **Comments (as deodorant)** — comments masking unclear code or workarounds.

## Axis 2 — Spec (Intent & Requirements)
Does the diff actually build what was asked for—no more, no less?
- **Missing:** Requirement or acceptance criterion absent or half-implemented.
- **Wrong:** Implemented differently from the requested behavior or edge case.
- **Extra (scope creep):** Unrequested features, opportunistic refactors, or unrelated file edits.
- **Stale docs:** Behavior changed without updating affected docs/README/specs.

## Axis 3 — Verify (Real Artifact + Clean Tree)
- Confirm the repo’s configured check passes on a **clean working tree** at the exact candidate commit SHA.
- If a project verification skill (`.pi/skills/verify-<app>/SKILL.md`) exists, read it (resolving skill-relative paths like `features/*.md` against the parent directory of `SKILL.md`) and drive the real running artifact. Report what you ran, what you observed, and anything you couldn’t run.

## Parallel Review Option
For larger changes, Standards and Spec can run in **two parallel cold reviewer subagents** so neither axis pollutes the other’s context, with results reported side by side.
