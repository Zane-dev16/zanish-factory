---
name: create-verification
description: >-
  Generates and proves a project-local verification skill at .pi/skills/verify-<app>/SKILL.md
  that drives the real running application like a user. Use during /setup-factory Task Zero or when
  no .pi/skills/verify-* skill exists yet. Do not use to initialize factory config or hooks (use
  /setup-factory) or for routine coding tasks.
---

# Create Verification Skill (Task Zero)

Generate `.pi/skills/verify-<app>/SKILL.md` only if no `.pi/skills/verify-*` exists yet; if one exists, use it directly.

## 1. Interview the Repo (Not the User)
Inspect the codebase first; ask the user only what cannot be observed:
- **Surface:** Primary user-facing surface (web UI, CLI/TUI, API, library) plus secondary surfaces.
- **Run command:** Exact documented start command, ports, env vars, seed data, and auth.
- **Drive harness:** Reuse existing harnesses first (Playwright, Cypress, PTY helpers, curl scripts); otherwise pick a generic recipe (browser/CDP, PTY/tmux, HTTP).
- **Evidence:** What proves real execution (screenshots, transcripts, response bodies, logs, exit codes, DB state).
- **Isolation:** Note whether two instances can run side by side (ports, data dirs).

If the checkout fails to build or start as-is, fix or report that first—never write a skill against a broken base.

## 2. Generate `.pi/skills/verify-<app>/SKILL.md`
Write the skill with zero placeholders and follow these authoring constraints:
- **Frontmatter:** `name: verify-<app>` and a third-person `description` naming the app, surface, when to use it, and when not to use it.
- **Progressive disclosure:** Keep `SKILL.md` under 200 lines; place feature details strictly one level deep under `features/*.md` using forward-slash paths.
- **Required sections:**
  - **Launch:** Exact start command, readiness signal (log line, port, prompt), and teardown.
  - **Doctor:** One read-only sanity check confirming the instance is worth driving.
  - **Drive:** Real commands/selectors from this repo (prefer stable handles like ARIA labels, routes, or CLI flags over coordinates).
  - **Evidence:** What to capture and where proof artifacts persist.
  - **Cleanup:** Tear down only what the run created; never kill by process name. Proof artifacts must survive teardown.

## 3. Seed `features/` (1 Level Deep)
Create `.pi/skills/verify-<app>/features/` with one file per top feature (top 3–5 from routes, commands, menus, or docs). Each file states: what it is, how a user reaches it, how to drive it with the harness, and the observable end state that proves it works.

Explicitly state in `SKILL.md` that skill-relative references (`features/*.md`) resolve against the parent directory of `SKILL.md`—never against the verifier’s working tree or worktree—because `.pi/` is gitignored.

## 4. Prove Before Handing Over
Execute the generated skill end to end on one feature (`Launch -> Doctor -> Drive -> Evidence -> Cleanup`). Verify proof artifacts survive cleanup and fix anything that fails. Never-executed instructions are a draft, not a deliverable.
