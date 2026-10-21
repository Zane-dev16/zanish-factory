---
name: diagnose-fix
description: Repro-first bug-fix loop ending in a shared-function fix plus held-out regression test. Model-invoked on bug tasks only, no command.
---

# Diagnose fix

Bug tasks only. Feature tasks skip this entirely. Loop: red repro first, shrink it, hypothesize, instrument, then fix where all callers route through. Keep a held-out regression test that fails without the patch. The fix report names the repro command (red before, green after) plus the shared function changed.
