---
name: addressing-blockers
description: Retry through available means before asking the human, and format true blockers plainly. Use when an agent is stuck or progress has stalled.
---

# Addressing blockers

Failed attempts are not human blockers by default. Agents try available means first: retry, fix, collaborate, reroute, or speak up with judgment. Progress is meaningful, not exhaustive.

## True blockers

When human input is truly needed, explain plainly with all four parts. What is stuck. Why it is stuck. Exactly what is needed from the human. What follows once it arrives.

## Routing through tools

Route true blockers through `requestHuman(taskId, question, context, urgency, format)`. Pick the format that fits. `yes_no` for one-way-door approvals. `choice` for picks among listed options. `free_text` for open input. Only true blockers and one-way doors ask. Reversible work proceeds without asking.

Retry malformed human answers up to 3 times, then escalate with all four parts. Park stalled-but-waiting work with `doneForNow(taskId, summary)` naming what is done and what is next.
