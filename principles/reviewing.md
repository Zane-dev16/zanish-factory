# Reviewing Principles (Two-Axis Cold Review + Live Verify)

Reviews run in a **fresh context that did not author the commit**. Keep **Standards**, **Spec**, and **Verify** strictly separate—never merge or rerank across axes, because passing one axis must never mask a failure on another.

## Axis 1 — Standards (`git diff <base>...<sha>`)
Does the diff conform to the repo’s documented coding standards and our building craft?

**Hard checks (cite `file:line` for every finding):**
- **No comments violation:** Narrating comments, commented-out code, stray TODOs, or workaround-rationalizing comments explaining away a defect instead of fixing it.
- **Commit protocol:** Conventional subject, declared scope, recorded identity, no bypassed hooks.
- **No dead code:** Unused exports, leftover scaffolding, unreferenced helpers, or speculative abstractions.
- **Tests for behavior:** Behavior changes carry tests that fail without the change.
- **No prose where a check belongs:** Rules that belong in a test, type, linter, or hook should be enforced there, not in prose.
- **Named shapes & depth:** Reuses existing domain shapes and deep modules instead of scattered conditionals or shallow pass-throughs.

**Code smell baseline (Fowler — always judgement calls; documented repo standards override):**
Skip anything automated tooling already enforces. Flag as labelled judgement calls with hunk citations:
- **Mysterious Name** — identifier doesn’t reveal what it holds or does.
- **Duplicated Code** — same logic shape repeated across hunks/files.
- **Feature Envy** — function reaches into another object’s internals more than its own.
- **Data Clumps** — same fields/params always travel together (needs one type).
- **Primitive Obsession** — raw string/number standing in for a real domain concept.
- **Repeated Switches** — same type/state dispatch cascade repeated across call sites.
- **Shotgun Surgery** — one logical change forces scattered edits across many files.
- **Divergent Change** — one module modified for multiple unrelated reasons.
- **Speculative Generality** — parameters, hooks, or abstractions built for unrequested future needs.
- **Message Chains** — deep `a.b().c().d()` coupling callers to internal structure.
- **Middle Man** — wrapper that only delegates onward without adding depth.
- **Refused Bequest** — subclass ignoring/overriding most of what it inherits.

## Axis 2 — Spec (`git diff <base>...<sha>` vs originating brief/plan)
Does the diff actually deliver what was asked for?

**Check (cite the exact requirement for every finding):**
- **Missing or partial requirements** silently dropped.
- **Scope creep** — behavior added that wasn’t requested.
- **Wrong implementation** — requirement looks touched, but edge cases or semantics don’t match.
- **Invalidated docs** — README, specs, or instructions left stale by the change.

## Axis 3 — Verify (Real Artifact + Clean Tree)
- Confirm the repo’s configured check passes on a **clean working tree** at the exact candidate commit SHA.
- If a project verification skill (`.pi/skills/verify-<app>/SKILL.md`) exists, read it (resolving skill-relative paths like `features/*.md` against the parent directory of `SKILL.md`) and drive the real running artifact. Report what you ran and observed.

## Parallel Review Option
For larger changes, Standards and Spec can run in **two parallel cold reviewer subagents** so neither axis pollutes the other’s context, with results reported side by side.
