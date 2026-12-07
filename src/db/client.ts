import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const DB_PATH = path.resolve(process.cwd(), 'data', 'auto_apply.db');
const SCHEMA_PATH = path.resolve(process.cwd(), 'src', 'db', 'schema.sql');

let dbInstance: Database.Database | null = null;

export function getDb(): Database.Database {
  if (dbInstance) return dbInstance;

  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new Database(DB_PATH);
  const schema = fs.readFileSync(SCHEMA_PATH, 'utf-8');
  db.exec(schema);
  runMigrations(db);

  dbInstance = db;
  return db;
}

function runMigrations(db: Database.Database): void {
  const columns = db
    .prepare(`PRAGMA table_info(jobs)`)
    .all() as Array<{ name: string }>;
  const colNames = new Set(columns.map((c) => c.name));

  if (!colNames.has('follow_up_status')) {
    db.exec(
      `ALTER TABLE jobs ADD COLUMN follow_up_status TEXT DEFAULT 'watching'`
    );
  }
  if (!colNames.has('follow_up_notes')) {
    db.exec(`ALTER TABLE jobs ADD COLUMN follow_up_notes TEXT`);
  }
  if (!colNames.has('follow_up_updated_at')) {
    db.exec(`ALTER TABLE jobs ADD COLUMN follow_up_updated_at TEXT`);
  }
  if (!colNames.has('apply_type')) {
    db.exec(
      `ALTER TABLE jobs ADD COLUMN apply_type TEXT NOT NULL DEFAULT 'easy_apply'`
    );
  }
  if (!colNames.has('source')) {
    db.exec(
      `ALTER TABLE jobs ADD COLUMN source TEXT NOT NULL DEFAULT 'linkedin'`
    );
  }
  if (!colNames.has('external_apply_url')) {
    db.exec(`ALTER TABLE jobs ADD COLUMN external_apply_url TEXT`);
  }
  if (!colNames.has('ats_platform')) {
    db.exec(`ALTER TABLE jobs ADD COLUMN ats_platform TEXT`);
  }

  db.exec(
    `UPDATE jobs
     SET follow_up_status = 'watching'
     WHERE status = 'applied' AND follow_up_status IS NULL`
  );

  // Migração segura da constraint CHECK(mode IN (...)) na tabela runs para aceitar modos radar e external_*
  const runsTableSql = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'`)
    .get() as { sql?: string } | undefined;
  if (
    runsTableSql?.sql &&
    (!runsTableSql.sql.includes("'radar'") ||
      !runsTableSql.sql.includes("'external_auto'") ||
      !runsTableSql.sql.includes("'sources'"))
  ) {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec(`
      BEGIN TRANSACTION;
      CREATE TABLE runs_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mode TEXT NOT NULL CHECK (mode IN ('auto', 'dry', 'retry_review', 'radar', 'external_dry', 'external_auto', 'sources')),
        started_at TEXT NOT NULL DEFAULT (datetime('now')),
        finished_at TEXT,
        status TEXT NOT NULL CHECK (
          status IN ('running', 'completed', 'aborted_captcha', 'aborted_rate_limit', 'aborted_selector_error', 'interrupted', 'failed')
        ),
        discovered_count INTEGER NOT NULL DEFAULT 0,
        applied_count INTEGER NOT NULL DEFAULT 0,
        needs_review_count INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        error_message TEXT
      );
      INSERT INTO runs_new SELECT * FROM runs;
      DROP TABLE runs;
      ALTER TABLE runs_new RENAME TO runs;
      COMMIT;
    `);
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}
