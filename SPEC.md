# Pi Software Factory — Experience Spec

## 1. Purpose
An autonomous workspace operated through Pi. The user describes what they want; a head agent coordinates other agents through implementation, verification, review, merge, and cleanup.

Not a fixed pipeline. A request may need one answer, several collaborators, or full delivery. The guarantees below are enforced; everything else is editable guidance.

## 2. Entering
`/factory` opens the head agent with its instructions and how to launch and reach others.

If none exists in the directory:
```
No factory found in this directory.
Run /setup-factory to create one.
```
Directory-scoped. No repository required. No layout modes.

`/setup-factory` looks at the workspace, proposes a useful start, asks only what materially affects setup, settles where agents run only if unclear, then creates a usable factory and summarizes it.

## 3. Starter defaults
Head, Builder, Verifier, Reviewer, plus `maintain-factory` and `addressing-blockers` skills. Recommended start; freely addable, removable, redefinable.

Suggested flow:
```
Builder implements and commits.
Factory opens a PR when ready.
Verifier checks functionality.
Reviewer checks code.
Factory merges and cleans up on required greens.
```
The head sets the actual flow per request and may use other specialists or orders.

## 4. Working
The user speaks naturally. The head decides what fits; nothing is forced through delivery. The factory can launch agents, pass messages between them, use subagents when useful, and stop task resources.

Agents converse in context; messages carry the relevant point, not full histories. No inbox duty. The user can ask what is running, why something hasn't merged, and see the relevant exchanges.

## 5. Delivery
Code changes use worktree and branch isolation. Direct answers don't. Factory configuration changes use whatever editing fits the change.

PRs open and merge without routine permission prompts.

- Review approval is the merge minimum.
- Where the flow includes verification, both approvals are required.
- Required approvals must cover the exact commit merged; new commits invalidate stale ones.
- Success is never claimed while required approvals are missing or failures stand.

Verification asks if it works; review asks if it's mergeable. They may overlap. Whether verification is in the flow, and how either is done, follows the chosen flow and customization.

## 6. Cleanup
After merge or explicit abandonment: release task resources, preserve work still needed, and surface incomplete cleanup. Completion is never faked.

## 7. Blockers and progress
Failed attempts aren't human blockers by default; agents try available means first. When human input is truly needed, the factory explains plainly: what's stuck, why, exactly what's needed, and what follows.

Progress is meaningful, not exhaustive. `Pause` means stop advancing and don't merge; work is left alone. `Stop working on this and clean up` abandons the task and triggers §6. Agents use judgment on fixing, collaborating, and speaking up.

## 8. Maintenance and scope
Factory changes happen through the head in ordinary language; `maintain-factory` applies them, with or without a dedicated maintainer. Changes are explained; clarification only when ambiguous.

The factory provides launch, messaging, lifecycle, merge-gate, and cleanup mechanics. Everything else stays flexible.
