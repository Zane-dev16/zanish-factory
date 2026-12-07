# Debugging Principles

Discipline for bugs and regressions. Never guess-and-patch before you have a tight red signal.

## 1. Build a Tight Feedback Loop First
Before hypothesizing, construct **one fast, deterministic, red-capable command** that triggers the user’s exact symptom (failing test, curl/HTTP script, CLI repro, headless browser script, trace replay, or minimal throwaway harness).
- Tighten it until it runs in seconds and asserts the exact bug symptom.
- For flaky bugs, raise reproduction rate (loop 100×, stress concurrency, narrow timing) until it reproduces reliably.
- If you genuinely cannot build a repro loop, stop and report what you tried and what artifact/access you need—do not speculate blindly.

## 2. Reproduce & Minimize
- Run the loop and confirm it reproduces the **user’s actual symptom** (not a nearby unrelated error).
- Shrink inputs, callers, and setup one cut at a time until every remaining element is load-bearing.

## 3. Hypothesize (3–5 Ranked, Falsifiable)
Generate 3–5 ranked hypotheses before editing code. Each must predict an observable outcome:
> *"If X is the cause, changing Y will make the bug disappear / changing Z will change the output to W."*

## 4. Instrument & Isolate
- Test one variable at a time (debugger/REPL first, targeted boundary logs second—never "log everything").
- Tag any temporary debug output with a unique prefix (e.g., `[DEBUG-7f2a]`) so cleanup is one grep.
- For performance regressions, measure a baseline and bisect before touching code.

## 5. Fix the Shared Root Cause + Regression Test
- Turn the minimized repro into a failing regression test at the **real seam** where callers hit the bug (watch it fail first).
- Fix the shared root cause—never patch one symptom site while leaving callers broken.
- Keep the fix focused on the root cause—never bundle unrelated refactors into a bug-fix commit.
- Re-run both the regression test and the original un-minimized repro loop; confirm green.

## 6. Clean Up
- Remove all `[DEBUG-...]` instrumentation and throwaway scripts (`grep` to verify).
- State the confirmed root cause in the commit message so the next engineer learns from it.
