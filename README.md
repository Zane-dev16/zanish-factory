# zanish-factory

Pi factory package. Manifest in `package.json`.

## Install

Prerequisites: Pi, Node.js, `git`, and the `pi-subagents` extension (provides the `subagent` tool
used for role dispatch).

```bash
# 1. Install the prerequisite subagent extension
pi install npm:pi-subagents

# 2. Clone zanish-factory, install its runtime dependency (@earendil-works/pi-durable), then register it with Pi
git clone <repo-url> zanish-factory
cd zanish-factory
npm install
pi install "$PWD"        # add -l to install for one project only
```

Run `npm install` before `pi install "$PWD"` so `@earendil-works/pi-durable` is present when Pi
loads the extension.

Verify both packages landed and the extension loads:

```bash
pi list                  # should list npm:pi-subagents and your zanish-factory path
pi -p --no-session "/factory status"
# Expected: Factory mode off for <cwd>. Durable store: <cwd>/.pi/factory/durable/factory.sqlite.
```

Then run `/setup-factory` (or `/factory`) in a git repository with `user.name` and `user.email`
configured. The head agent dispatches builder, verifier, and reviewer through one lane per task;
task state and approvals live in a durable store and the merge gate checks terminal role-session
receipts on the exact commit. See [`docs/durable.md`](docs/durable.md) for the authority split,
task state, lane recovery, install/pin, acceptance evidence, and removal record.

Run `scripts/verify-factory.sh` for the package gate.

Re-run `scripts/install-hooks.sh` after the package moves to another checkout (merge, re-clone,
lane cleanup): `core.hooksPath` holds an absolute path and would otherwise dangle.
