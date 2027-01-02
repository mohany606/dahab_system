import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';

/** Additive migration: history remains intact; only future printing creates jobs. */
export function createPrintJobSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS print_business_scope (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS print_jobs (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, order_id INTEGER, bill_id INTEGER,
      operation_id TEXT NOT NULL, document_type TEXT NOT NULL,
      station_id TEXT, printer_id TEXT, printer_json TEXT, printer_key TEXT,
      snapshot_json TEXT NOT NULL, bytes BLOB,
      idempotency_key TEXT NOT NULL, parent_job_id TEXT,
      status TEXT NOT NULL CHECK(status IN ('pending','dispatching','submitted','failed','uncertain')),
      attempt_count INTEGER NOT NULL DEFAULT 0, safe_to_retry INTEGER NOT NULL DEFAULT 0,
      failure_class TEXT, failure_detail TEXT, spool_job_id INTEGER,
      drawer_key TEXT, drawer_claimed INTEGER NOT NULL DEFAULT 0,
      created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      next_attempt_at TEXT, submitted_at TEXT,
      UNIQUE(tenant_id, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS idx_print_jobs_status ON print_jobs(tenant_id,status,next_attempt_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_print_jobs_parent ON print_jobs(tenant_id,parent_job_id) WHERE parent_job_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS print_job_items (
      tenant_id TEXT NOT NULL, item_id INTEGER NOT NULL, job_id TEXT NOT NULL REFERENCES print_jobs(id),
      PRIMARY KEY(tenant_id,item_id)
    );
    CREATE TABLE IF NOT EXISTS print_drawer_claims (
      tenant_id TEXT NOT NULL, payment_key TEXT NOT NULL, job_id TEXT NOT NULL,
      claimed_at TEXT NOT NULL, PRIMARY KEY(tenant_id,payment_key)
    );
  `);
  if (!db.prepare('SELECT id FROM print_business_scope LIMIT 1').get()) {
    db.prepare('INSERT INTO print_business_scope(id) VALUES(?)').run(randomUUID());
  }
}
