# zanish-factory

Ultra-thin Pi software factory for launching typed, multiplayer agent teams with structured engineering principles, git commit hygiene, and exact-commit honesty.

Zero runtime npm dependencies (uses Node’s built-in `node:sqlite`), zero forced pipelines, zero bloated worktree state machines.

## How It Works

1. **Multiplayer team coordination (`agents/head.md`):** Turns Pi into a flexible coordinator that launches typed subagents (via `pi-subagents` or `@tintinweb/pi-subagents`)—solo answers, a single builder, parallel builders in isolated worktrees, or parallel Standards + Spec cold reviewers. No mandatory planner or mandatory reviewer.
2. **Structured engineering craft (`principles/` + `agents/`):**
   - `principles/building.md` — **no comments**, reuse-first ladder, deep modules & named shapes, deletion test, behavior tests, run & observe notes.
   - `principles/reviewing.md` — strict two-axis **Standards vs Spec** cold review, Fowler code-smell baseline, no-comments enforcement, live artifact verify.
   - `principles/debugging.md` — tight red feedback loop first, minimize, 3–5 falsifiable hypotheses, shared root cause + regression test, clean instrumentation.
   - `principles/planning.md` — explore facts first, grill decisions one at a time, deep-module seams, tracer-bullet slices.
   - `principles/commit-protocol.md` — conventional commits, declared `commitScopes`, recorded git identity.
   - `principles/` stays out of `pi.skills` so it never bloats the shared catalog—the head passes exact file paths to each subagent.
3. **3 lightweight tools (`extensions/factory.ts` + `extensions/store.ts`):**
   - `runCheck(cwd?)` — runs your repo’s configured check on a clean tree and stamps the exact `HEAD` SHA in `.pi/factory/state.sqlite`.
   - `recordReview(commit, standards, spec, verify?)` — *optional* two-axis review stamp when you chose to run a cold reviewer.
   - `commitStatus(cwd?)` — reports exact-SHA check/review status, flags stale SHAs immediately after new commits, and verifies commit-guard hooks/range. Never fails just because no reviewer was run.
4. **Git hygiene & per-repo memory:** `scripts/commit-guard.mjs` + tracked `commit-msg` hook enforce identity and conventional scopes; `/setup-factory` writes `.pi/factory.json`, excludes `.pi/` via `.git/info/exclude`, wires hooks, and triggers Task Zero to create and prove `.pi/skills/verify-<app>/SKILL.md`.

## Prerequisites

- **Pi** (`pi --version`) with a subagent package installed (`pi install npm:pi-subagents` or `pi install npm:@tintinweb/pi-subagents`)
- **Node.js `>=22.19.0`** (for built-in `node:sqlite`)
- **git** and **bash**

## Install

Install directly from GitHub with Pi (zero `npm install` dependencies):

```bash
pi install https://github.com/Zane-dev16/zanish-factory
```

*(Also supports `pi install git:github.com/Zane-dev16/zanish-factory`, or `pi install -l https://github.com/Zane-dev16/zanish-factory` for project-local install.)*

Or install from a local clone (for editing `principles/` or developing the extension):

```bash
git clone https://github.com/Zane-dev16/zanish-factory.git
pi install ./zanish-factory
```

Verify installation:

```bash
pi list
pi -p --no-session "/factory status" 2>&1
```

*(Using Antigravity instead of Pi? See the sister AGY plugin: [Zane-dev16/zanish-factory-agy](https://github.com/Zane-dev16/zanish-factory-agy).)*

## Setup a Project

Ensure git identity is configured in the target repo:

```bash
cd /path/to/your-repo
git config user.name && git config user.email
```

Launch `pi` and run `/setup-factory` (or headless: `pi -p "/setup-factory" 2>&1`). Re-running `/setup-factory` updates idempotently without overwriting your settings.

## Everyday Usage

- **Just talk normally:** Factory mode persists in `.pi/factory.json` (`"mode": "on"`). Tell the head what you want—whether solo work, one builder without a reviewer, parallel builders, or a builder + cold reviewer.
- **Toggle mode:** `/factory on`, `/factory off`, `/factory status`, or say `stop factory` / `start factory` in chat.
- **Customize craft:** Edit `principles/*.md` anytime; every newly spawned subagent inherits the updated principles automatically.

## Layout

```text
zanish-factory/
├── package.json                   # Zero runtime dependencies
├── extensions/
│   ├── factory.ts                 # /factory, /setup-factory, mode hooks, 3 tools (runCheck, recordReview, commitStatus)
│   └── store.ts                   # ~120-line built-in node:sqlite store
├── principles/                    # Structured, editable craft library (outside pi.skills)
│   ├── building.md
│   ├── reviewing.md
│   ├── debugging.md
│   ├── planning.md
│   └── commit-protocol.md
├── agents/                        # Thin roles composing principles/
│   ├── head.md
│   ├── builder.md
│   ├── debugger.md
│   ├── reviewer.md
│   ├── planner.md
│   └── docs-updater.md
├── skills/
│   └── create-verification/       # Generates & proves .pi/skills/verify-<app>/SKILL.md
└── scripts/
    ├── commit-guard.mjs           # Commit message, identity, scope & range validator
    ├── check-commits.sh           # One-line pre-merge range check
    ├── install-hooks.sh + hooks/  # Wires core.hooksPath -> commit-msg
    ├── verify-factory.sh          # Static + behavioral gate
    └── verify-tools.mjs           # Behavioral test suite
```

## License

MIT. See [LICENSE](LICENSE).
