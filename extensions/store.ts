import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type CheckRecord = {
  sha: string;
  command: string;
  cwd: string;
  exitCode: number;
  ok: boolean;
  clean: boolean;
  summary: string;
  createdAt: string;
};

export type ReviewAxis = {
  ok: boolean;
  findings: string;
};

export type ReviewRecord = {
  sha: string;
  ok: boolean;
  standards: ReviewAxis;
  spec: ReviewAxis;
  verify?: ReviewAxis;
  reviewerSessionId?: string;
  summary?: string;
  createdAt: string;
};

const STATE_REL = path.join(".pi", "factory", "state.sqlite");

export function statePath(scopeDir: string): string {
  return path.join(path.resolve(scopeDir), STATE_REL);
}

function openDb(scopeDir: string): DatabaseSync {
  const file = statePath(scopeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sha TEXT NOT NULL,
      command TEXT NOT NULL,
      cwd TEXT NOT NULL,
      exit_code INTEGER NOT NULL,
      ok INTEGER NOT NULL,
      clean INTEGER NOT NULL,
      summary TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sha TEXT NOT NULL,
      ok INTEGER NOT NULL,
      standards_ok INTEGER NOT NULL,
      standards_findings TEXT NOT NULL,
      spec_ok INTEGER NOT NULL,
      spec_findings TEXT NOT NULL,
      verify_ok INTEGER,
      verify_findings TEXT,
      reviewer_session_id TEXT,
      summary TEXT,
      created_at TEXT NOT NULL
    );
  `);
  return db;
}

export function probeStore(scopeDir: string): string {
  const db = openDb(scopeDir);
  db.close();
  return statePath(scopeDir);
}

export function saveCheck(scopeDir: string, record: CheckRecord): void {
  const db = openDb(scopeDir);
  try {
    db.prepare(
      `INSERT INTO checks (sha, command, cwd, exit_code, ok, clean, summary, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.sha,
      record.command,
      record.cwd,
      record.exitCode,
      record.ok ? 1 : 0,
      record.clean ? 1 : 0,
      record.summary,
      record.createdAt,
    );
  } finally {
    db.close();
  }
}

export function latestCheck(scopeDir: string): CheckRecord | null {
  const db = openDb(scopeDir);
  try {
    const row = db.prepare(`SELECT * FROM checks ORDER BY id DESC LIMIT 1`).get() as any;
    if (!row) return null;
    return {
      sha: String(row.sha),
      command: String(row.command),
      cwd: String(row.cwd),
      exitCode: Number(row.exit_code),
      ok: Number(row.ok) === 1,
      clean: Number(row.clean) === 1,
      summary: String(row.summary),
      createdAt: String(row.created_at),
    };
  } finally {
    db.close();
  }
}

export function saveReview(scopeDir: string, record: ReviewRecord): void {
  const db = openDb(scopeDir);
  try {
    db.prepare(
      `INSERT INTO reviews (
        sha, ok, standards_ok, standards_findings, spec_ok, spec_findings,
        verify_ok, verify_findings, reviewer_session_id, summary, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.sha,
      record.ok ? 1 : 0,
      record.standards.ok ? 1 : 0,
      record.standards.findings,
      record.spec.ok ? 1 : 0,
      record.spec.findings,
      record.verify ? (record.verify.ok ? 1 : 0) : null,
      record.verify ? record.verify.findings : null,
      record.reviewerSessionId ?? null,
      record.summary ?? null,
      record.createdAt,
    );
  } finally {
    db.close();
  }
}

export function latestReview(scopeDir: string): ReviewRecord | null {
  const db = openDb(scopeDir);
  try {
    const row = db.prepare(`SELECT * FROM reviews ORDER BY id DESC LIMIT 1`).get() as any;
    if (!row) return null;
    return {
      sha: String(row.sha),
      ok: Number(row.ok) === 1,
      standards: { ok: Number(row.standards_ok) === 1, findings: String(row.standards_findings) },
      spec: { ok: Number(row.spec_ok) === 1, findings: String(row.spec_findings) },
      ...(row.verify_ok !== null && row.verify_ok !== undefined
        ? { verify: { ok: Number(row.verify_ok) === 1, findings: String(row.verify_findings ?? "") } }
        : {}),
      ...(row.reviewer_session_id ? { reviewerSessionId: String(row.reviewer_session_id) } : {}),
      ...(row.summary ? { summary: String(row.summary) } : {}),
      createdAt: String(row.created_at),
    };
  } finally {
    db.close();
  }
}
