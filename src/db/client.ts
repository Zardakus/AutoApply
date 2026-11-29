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

  db.exec(
    `UPDATE jobs
     SET follow_up_status = 'watching'
     WHERE status = 'applied' AND follow_up_status IS NULL`
  );
}

export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}
