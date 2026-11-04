# zanish-factory

Pi factory package. Manifest in `package.json`.

Install it as a Pi package, then run `/factory` or `/setup-factory` in the project directory. The head agent dispatches builder, verifier, and reviewer through one lane per task and a merge gate that records approvals on the exact commit.

Run `scripts/verify-factory.sh` for the package gate.
