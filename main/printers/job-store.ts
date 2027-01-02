import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';

export type JobStatus = 'pending' | 'dispatching' | 'submitted' | 'failed' | 'uncertain';
export type DocumentSnapshot = {
  kind: 'kot' | 'receipt' | 'delivery_slip';
  order: any;
  bill?: any;
  business?: any;
  items?: any[];
  contact?: any;
  settings: Record<string, string>;
  template?: string;
  language?: string;
  additionalLanguage?: string;
  stationName?: string;
  kitchenMetadata?: Record<string, unknown>;
  isReprint?: boolean;
  showCustomerPhone?: boolean;
};
export type PrintJob = {
  id: string;
  tenant_id: string;
  order_id: number;
  bill_id: number | null;
  operation_id: string;
  document_type: DocumentSnapshot['kind'];
  station_id: string | null;
  printer_id: string | null;
  printer_json: string | null;
  printer_key: string | null;
  parent_job_id: string | null;
  spool_job_id: number | null;
  next_attempt_at: string | null;
  submitted_at: string | null;
  created_by: string | null;
  snapshot_json: string;
  bytes: Buffer | null;
  status: JobStatus;
  attempt_count: number;
  safe_to_retry: number;
  failure_class: string | null;
  failure_detail: string | null;
  drawer_key: string | null;
  drawer_claimed: number;
  created_at: string;
  updated_at: string;
  idempotency_key: string;
};
export function businessScope(db: Database.Database): string {
  const row = db.prepare('SELECT id FROM print_business_scope LIMIT 1').get() as
    | { id: string }
    | undefined;
  if (!row) throw new Error('Print job schema is not initialized');
  return row.id;
}
export function jobById(db: Database.Database, id: string): PrintJob | undefined {
  return db
    .prepare('SELECT * FROM print_jobs WHERE tenant_id=? AND id=?')
    .get(businessScope(db), id) as PrintJob | undefined;
}
export function insertJob(
  db: Database.Database,
  input: {
    operationId: string;
    key: string;
    snapshot: DocumentSnapshot;
    printer?: any;
    stationId?: string;
    itemIds?: number[];
    actorId?: string | null;
    error?: string;
    reviewReason?: string;
    parentJobId?: string;
    drawerKey?: string;
  },
): PrintJob {
  const scope = businessScope(db);
  const create = db.transaction(() => {
    const prior = db
      .prepare('SELECT * FROM print_jobs WHERE tenant_id=? AND idempotency_key=?')
      .get(scope, input.key) as PrintJob | undefined;
    if (prior) return prior;
    const id = randomUUID();
    db.prepare(`INSERT INTO print_jobs(id,tenant_id,order_id,bill_id,operation_id,document_type,
      station_id,printer_id,printer_json,printer_key,snapshot_json,idempotency_key,parent_job_id,status,
      failure_class,failure_detail,drawer_key,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))`).run(
      id,
      scope,
      input.snapshot.order.id,
      input.snapshot.bill?.id || null,
      input.operationId,
      input.snapshot.kind,
      input.stationId ?? null,
      input.printer?.id ?? null,
      input.printer ? JSON.stringify(input.printer) : null,
      input.printer
        ? input.printer.connection_type === 'usb'
          ? `queue:${String(input.printer.name).toLowerCase()}`
          : `tcp:${String(input.printer.ip_address).trim().toLowerCase()}:${input.printer.port || 9100}`
        : null,
      JSON.stringify(input.snapshot),
      input.key,
      input.parentJobId ?? null,
      input.reviewReason ? 'uncertain' : input.error ? 'failed' : 'pending',
      input.reviewReason ? 'unknown' : input.error ? 'not_configured' : null,
      input.reviewReason ?? input.error ?? null,
      input.drawerKey ?? null,
      input.actorId ?? null,
    );
    for (const itemId of input.itemIds ?? []) {
      db.prepare('INSERT INTO print_job_items(tenant_id,item_id,job_id) VALUES(?,?,?)').run(
        scope,
        itemId,
        id,
      );
    }
    if (input.error && !input.reviewReason)
      db.prepare('UPDATE print_jobs SET safe_to_retry=1 WHERE id=?').run(id);
    return jobById(db, id)!;
  });
  return create();
}
export function publicJob(job: PrintJob): Record<string, unknown> {
  const snapshot = JSON.parse(job.snapshot_json) as DocumentSnapshot;
  const printer = job.printer_json ? JSON.parse(job.printer_json) : null;
  return {
    id: job.id,
    tenant_id: job.tenant_id,
    order_id: job.order_id,
    bill_id: job.bill_id,
    order_number: snapshot.order.order_number,
    bill_number: snapshot.bill?.bill_number,
    document_type: job.document_type,
    station_id: job.station_id,
    station_name: snapshot.stationName,
    printer_id: job.printer_id,
    printer_name: printer?.name,
    status: job.status,
    attempt_count: job.attempt_count,
    safe_to_retry: job.status === 'failed' && job.safe_to_retry === 1,
    failure_class: job.failure_class,
    detail: job.failure_detail,
    created_at: job.created_at,
    updated_at: job.updated_at,
  };
}
