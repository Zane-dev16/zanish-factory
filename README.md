# zanish-factory

Pi factory package. Manifest in `package.json`.

Install it as a Pi package, then run `/factory` or `/setup-factory` in the project directory. The
head agent dispatches builder, verifier, and reviewer through one lane per task; task state and
approvals live in a durable store and the merge gate checks terminal role-session receipts on the
exact commit. See [`docs/durable.md`](docs/durable.md) for the authority split, task state, lane
recovery, install/pin, acceptance evidence, and removal record.

Run `scripts/verify-factory.sh` for the package gate.

Re-run `scripts/install-hooks.sh` after the package moves to another checkout (merge, re-clone,
lane cleanup): `core.hooksPath` holds an absolute path and would otherwise dangle.
