#!/usr/bin/env node
// Reads and writes one factory ledger from a separate process.
//
// The gate uses it for the two claims a same-process test cannot make honestly:
//   durable-probe.mjs write <scope> <taskId>  -- commit a task, then exit without close (a crash)
//   durable-probe.mjs read  <scope> <taskId>  -- open the same file, print what is committed
// It talks to extensions/durable directly, so it proves the store, not the tools.
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const DURABLE = fileURLToPath(new URL("../extensions/durable/index.ts", import.meta.url));

function fail(message) {
  console.error(message);
  process.exit(2);
}

const [command, scopeArg, taskId = "probe"] = process.argv.slice(2);
if (!command || !scopeArg) fail("usage: durable-probe.mjs write|read <scope-dir> [task-id]");
const scopeDir = path.resolve(scopeArg);
let durable;
try {
  durable = await import(new URL(`file://${DURABLE}`).href);
} catch (error) {
  fail(`cannot load the durable module at ${DURABLE}: ${error instanceof Error ? error.message : String(error)}`);
}

if (command === "write") {
  const commit = "abcdef1";
  const check = {
    command: "npm test",
    cwd: scopeDir,
    commit,
    exitCode: 0,
    ok: true,
    at: new Date().toISOString(),
    summary: "probe check",
  };
  const result = await durable.updateTask(
    scopeDir,
    taskId,
    (task) => {
      task.status = "reviewing";
      task.size = "small";
      task.why = "durable probe";
      task.commit = commit;
      // Deliberately the pre-session approval shape: these rows have no session receipt, so the
      // probe proves the store survives a crash without claiming the merge gate would accept them.
      task.approvals = [
        { role: "reviewer", commit, ok: true },
        { role: "verifier", commit, ok: true },
      ];
      task.check = check;
    },
    { event: { kind: "reviewing", commit } },
  );
  process.stdout.write(`${JSON.stringify({ task: result.task, eventCount: result.eventCount })}\n`);
  // A crash after the commit: no close, no flush of anything else. The commit must survive.
  process.exit(0);
}

if (command === "read") {
  const task = await durable.readTask(scopeDir, taskId);
  const ledger = await durable.readLedger(scopeDir);
  // Role sessions are separate durable tasks; read them too, so a second process proves the
  // worker records, not just the ids the ledger copied.
  const store = await durable.storeFor(scopeDir);
  const sessions = [];
  for (const session of task?.sessions ?? []) {
    const record = await store.harness.getTask(session.taskId, store.runtime.context);
    sessions.push({ ...session, kind: record?.kind, status: record?.state?.status, state: record?.state });
  }
  process.stdout.write(
    `${JSON.stringify({ task, events: ledger.events.filter((event) => event.taskId === taskId), sessions })}\n`,
  );
  await durable.closeStores();
  process.exit(0);
}

fail(`unknown command "${command}"`);
