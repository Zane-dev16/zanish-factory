# Building Principles

Core craft standards every writing agent follows. Project-documented rules override these when they conflict.

## 1. No Comments
- **Write self-explanatory code instead of comments.** Clear names, small focused functions, and explicit data shapes replace narration.
- **Forbidden:**
  - Narrating comments (`// increment counter`, `// loop over users`).
  - Workaround-rationalizing comments that explain away a bug or hack instead of fixing the root cause.
  - Commented-out dead code or stray `TODO` / `FIXME` placeholders.
- **Rare exception:** Only when an external constraint is genuinely invisible from the code itself (e.g., an upstream bug ticket URL, a non-obvious ordering invariant, or a regex/bit-trick contract)—one crisp sentence on *why*, never *what*. Default to zero comments.

## 2. Reuse-First Ladder (Check in Order Before Writing New Code)
Evaluate each step in order before introducing new code or abstractions:
1. **Do we need it at all?** Can we delete or simplify instead?
2. **Already in the codebase?** Grep for existing helpers, shapes, or patterns first.
3. **Standard library / language built-in?** Prefer stdlib over hand-rolled utilities.
4. **Native platform capability?** Use what the runtime/OS/framework already provides.
5. **Already-installed dependency?** Reuse before adding a new package.
6. **Only then write new code**—and delete any dead weight it replaces in the same change.

## 3. Deep Modules & Named Shapes
- **Small interface, deep implementation:** Hide complexity behind a clean, minimal interface rather than scattering shallow pass-through wrappers.
- **The deletion test:** Imagine deleting a helper/module. If complexity vanishes, it was a pass-through—inline it. If complexity reappears across multiple callers, it earns its keep.
- **One adapter = hypothetical seam:** Introduce an abstraction layer or pluggable interface only when two real variations exist today.
- **Name the shape first:** For stateful logic, branching, or concepts shared across 2+ files, define the data shape / state machine / explicit types first, then code to it. Avoid primitive obsession and scattered `if`/`switch` cascades.
- **Testable seams:** Accept dependencies rather than hardcoding them inside business logic; return values rather than hiding side effects.

## 4. Cleanliness & Behavior Tests
- **No dead code:** No unused exports, unreachable branches, leftover scaffolding, or backwards-compatibility shims nobody asked for.
- **Tests for behavior:** Every behavior change or bug fix carries a test that fails without the patch and passes with it. Prefer enforcing rules in tests/linters/hooks over prose.
- **Small, verifiable commits:** Each commit leaves the tree working and follows `principles/commit-protocol.md`.

## 5. Run & Observe + Small Context
- Every code change ends with **how to run it and how to observe it**: exact command + expected output/state.
- Report changes using `path:line` pointers + concise summaries (5 lines max per area)—never paste full files into handoff messages.
