# Factory no-config fallback

With no factory configured, `/factory` refuses to dispatch and points the user at setup.

## Sub-features

- `fallback-first-line` reports no factory found in this directory.
- `fallback-second-line` directs the user to run setup-factory.

## How to get to it (user POV)

- Run `/factory` in a directory with no `.pi/factory.json`.

## Driving it with harness

Preconditions:

- Temp dir with no `.pi/factory.json`.
- Plain `pi` in that dir. The extension is installed as a Pi package; do not pass `-e`.

- **Trigger fallback.** Run bare `/factory`. Expect exactly two lines:
  `No factory found in this directory.` then `Run /setup-factory to create one.`
- **Status is not the fallback.** `/factory status` answers
  `Factory mode off for <dir>. Durable store: <dir>/.pi/factory/durable/factory.sqlite.` even
  with no config, because status is handled before the config check. Only bare `/factory`, `on`,
  `tasks`, or an argument reach the fallback.
- **Proof.** Save transcript under `.pi/factory/verify/<UTC-stamp>/factory-fallback/` showing
  both lines.

## Gotchas

- A leftover `.pi/factory.json` from another run suppresses the fallback; verify absence first.
- State map is keyed by cwd, so the fallback depends on the directory you launch from.
