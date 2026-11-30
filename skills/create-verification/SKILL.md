---
name: create-verification
description: Generate a project-local verification skill that drives the app the way a user does. Model-invoked when head finds no `.pi/skills/verify-<app>/`.
---

# Create verification

Head checks for `.pi/skills/verify-<app>/` first. If it exists, use it. If missing, task zero is to generate it, then prove it before handing over.

## Interview the repo, not the user

Answer from the codebase. Ask the user only what you cannot observe.

- **Surface:** what does a user touch? Web UI, CLI/TUI, API, library? Pick the primary one, note the rest.
- **Run command:** how does the app start locally? Prefer the repo's own documented command. Note ports, env vars, seed data, auth.
- **Drive harness:** how can an agent drive it? Existing harnesses first: Playwright/Cypress specs, PTY helpers, curl-able endpoints. Only then pick a generic recipe (browser/CDP for web, tmux/PTY for CLI/TUI, plain HTTP for services).
- **Evidence:** what proves it worked? Screenshots, transcripts, response bodies, logs, exit codes, DB state.
- **Isolation:** can two instances run side by side (ports, data dirs)? If not, say so in the generated skill.

If the checkout does not build or start as-is, fix that first or report it precisely. A skill written against a broken base teaches wrong steps.

## Generate the skill

Write `.pi/skills/verify-<app>/SKILL.md` with frontmatter (`name: verify-<app>`, description naming app, surface, and when to use it) and these sections, grounded in what the interview found, no placeholders:

- **Launch:** exact start command, how to tell it is ready (log line, port answering, prompt), teardown.
- **Doctor:** one read-only check answering "is this instance worth driving?"
- **Drive:** harness recipe with real selectors/commands from this repo, not examples. Prefer stable handles (ARIA labels, routes, prompt strings) over coordinates.
- **Evidence:** what to capture and where it goes. Drive the real user path, capture action plus resulting state, verify side effects alongside what is visible.
- **Cleanup:** tear down what the run created. Never kill by process name. Proof artifacts survive teardown.

## Seed the features map

Create `.pi/skills/verify-<app>/features/` with one file per top feature (top 3-5 from routes, commands, menus, docs). Each file answers: what it is, how a user reaches it, how to drive it with the harness, what end state proves it works.

In `SKILL.md`, state that skill-relative references (such as `features/*.md`) resolve against the skill directory (the parent of `SKILL.md`), never against the verifier's task lane or working directory, because `.pi/` is gitignored and absent from lanes.

## Prove it before handing over

Run the generated instructions once on one feature: launch, doctor, drive, evidence, cleanup. Confirm the evidence still exists after cleanup. Fix what fails. Never-executed counts as draft, not a deliverable.
