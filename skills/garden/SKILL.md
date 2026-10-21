---
name: garden
description: Periodic scan for banned patterns and footguns. Model-invoked when asked or weekly, never blocking merge.
---

# Garden

Scan for banned patterns and footguns, accumulate findings grouped by root cause in a doc, review every few days. Dispatch one coordinator per root cause, not N lone fixes. Cadence is when asked or weekly, never blocking merge.
