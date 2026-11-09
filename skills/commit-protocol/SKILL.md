---
name: commit-protocol
description: Factory commit protocol: the recorded factory identity in .pi/factory.json that git config must match, conventional messages with a closed scope list, the tracked local hook, and the pre-merge range check.
---

# Commit protocol

This is the factory's commit protocol. It is delivered BY PATH, never registered in
`package.json` `pi.skills`: pi.skills registration publishes a skill into the main session's
shared catalog, where every child would see it. Delivered by path in the launch brief, it stays
role-private — only builder and head receive it.

Identity and message expectations come from the standard-commit source. Do not copy them here;
read the source when you commit:

    /root/.agents/skills/standard-commit/SKILL.md

What this protocol adds on top of that source:

## Closed scope list

The scope is required and must be exactly one of:

    factory | docs | agents | skills

No other scope passes. `scripts/commit-guard.mjs` enforces exactly this set.

## Local hook

`scripts/install-hooks.sh` points `core.hooksPath` at the tracked hooks dir
(`scripts/hooks`, absolute) so the tracked `commit-msg` hook runs
`node scripts/commit-guard.mjs --message-file <file>` on every commit. A rejection prints the
reason and a valid example line. Run the installer in every repo that hosts factory commits;
it defaults to the package repo, and takes repo paths as arguments (run it for the workspace
repo too). When the package moves to another checkout (merge, re-clone, lane cleanup), re-run
the installer from that checkout so `core.hooksPath` never dangles.

## Pre-merge range check

The configured gate (`scripts/verify-factory.sh`) runs
`node scripts/commit-guard.mjs --range <base>..HEAD` and `--hooks` before any merge. The range
check re-checks every commit in the range — including ones made with `--no-verify` or outside
the normal path — and rejects any commit whose author or committer is not the recorded factory
identity. A clean range passes; a bad one fails the gate.

## Honest limit

Catalog isolation is the guarantee: a role-private skill delivered by path never enters the
shared skill list, so a child receives it only when a brief names it. It is not a filesystem
boundary: a child with read or bash can still find and open the file, from a briefed path or
by searching the checkout. Do not claim stronger isolation.
