import type Database from 'better-sqlite3';
import { getDatabase, withDatabaseRequest } from '../db';
import {
  dispatchPrint,
  printReceipt,
  printKOT,
  printDeliverySlip,
  classifyPrintFailure,
  appendCashDrawerPulse,
  type DispatchResult,
} from './thermal';
import { withPrintCapture, type PrintCapture } from './job-context';
import { businessScope, jobById, type PrintJob, type DocumentSnapshot } from './job-store';
import { isKitchenItem } from '../../shared/order-item-status';
import { isKotItemPending } from '../../shared/print';
import { emitDomainEvent } from '../services/domain-events';

export async function renderJob(job: PrintJob): Promise<Buffer> {
  const s = JSON.parse(job.snapshot_json) as DocumentSnapshot;
  const printer = JSON.parse(job.printer_json!);
  const context: PrintCapture = {
    printer,
    settings: s.settings,
    kitchenMetadata: s.kitchenMetadata,
  };
  const result = await withPrintCapture(context, () => {
    const unicode = s.settings.printer_use_unicode === 'true';
    const shaping =
      s.settings.printer_arabic_shaping === undefined
        ? undefined
        : s.settings.printer_arabic_shaping === 'true';
    if (s.kind === 'kot')
      return printKOT(
        s.order,
        s.items ?? [],
        s.stationName ?? 'Kitchen',
        unicode,
        printer,
        undefined,
        shaping,
        s.language,
      );
    if (s.kind === 'delivery_slip')
      return printDeliverySlip(
        s.order,
        s.items ?? [],
        s.contact,
        unicode,
        printer,
        undefined,
        shaping,
        s.language,
        s.showCustomerPhone !== false,
      );
    return printReceipt(
      s.order,
      s.bill,
      s.business,
      s.template,
      unicode,
      s.isReprint,
      undefined,
      shaping,
      s.language,
      s.additionalLanguage,
    );
  });
  if (!result.ok || !context.bytes)
    throw new Error(result.detail || 'Document could not be prepared');
  return context.bytes;
}
type Driver = { render: (job: PrintJob) => Promise<Buffer>; send: typeof dispatchPrint };
let driver: Driver = { render: renderJob, send: dispatchPrint };
/** Isolated tests replace both physical boundaries. */
export function setPrintJobDriver(next?: Driver): void {
  driver = next ?? { render: renderJob, send: dispatchPrint };
}
const physicalLocks = new Set<string>();
let timer: ReturnType<typeof setInterval> | null = null;
const active = new Set<Promise<void>>();

export function recoverPrintJobs(db: Database.Database, restored = false): void {
  db.prepare(`UPDATE print_jobs SET status='uncertain',safe_to_retry=0,next_attempt_at=NULL,
    failure_detail=?,updated_at=datetime('now') WHERE tenant_id=? AND
    (status='dispatching' ${restored ? "OR status IN ('pending','failed')" : ''})`).run(
    restored
      ? 'Restored print history may predate paper output. Check paper before reprinting.'
      : 'Printing was interrupted. The printer may already have accepted this job. Check paper before reprinting.',
    businessScope(db),
  );
}
function printerKey(job: PrintJob): string {
  if (!job.printer_json) return `missing:${job.id}`;
  const p = JSON.parse(job.printer_json);
  return p.connection_type === 'usb'
    ? `queue:${String(p.name).toLowerCase()}`
    : `tcp:${String(p.ip_address).trim().toLowerCase()}:${p.port || 9100}`;
}
async function processOne(db: Database.Database, id: string): Promise<void> {
  const original = jobById(db, id);
  if (!original) return;
  const key = printerKey(original);
  if (physicalLocks.has(key)) return;
  physicalLocks.add(key);
  try {
    const claim = db
      .prepare(`UPDATE print_jobs SET status='dispatching',attempt_count=attempt_count+1,
      updated_at=datetime('now'),next_attempt_at=NULL WHERE id=? AND tenant_id=?
      AND (status='pending' OR (status='failed' AND safe_to_retry=1 AND next_attempt_at IS NOT NULL AND next_attempt_at<=datetime('now')))
      AND NOT EXISTS(SELECT 1 FROM print_jobs p WHERE p.tenant_id=print_jobs.tenant_id AND p.status='dispatching' AND p.printer_key=print_jobs.printer_key)`)
      .run(id, businessScope(db));
    if (!claim.changes) return;
    const job = jobById(db, id)!;
    const snapshot = JSON.parse(job.snapshot_json) as DocumentSnapshot;
    if (
      job.document_type === 'kot' &&
      !snapshot.isReprint &&
      snapshot.items?.some((item) => {
        const current = db
          .prepare('SELECT status,requires_kitchen FROM order_items WHERE id=? AND order_id=?')
          .get(item.id, job.order_id);
        return (
          !current ||
          !isKitchenItem(current) ||
          !isKotItemPending((current as { status: string }).status)
        );
      })
    ) {
      db.prepare(
        "UPDATE print_jobs SET status='failed',safe_to_retry=0,failure_class='needs_attention',failure_detail=?,updated_at=datetime('now') WHERE id=?",
      ).run(
        'Kitchen items are no longer pending. This ticket was not submitted. Review the order; no amendment or cancellation ticket was sent.',
        id,
      );
      return;
    }
    let bytes: Buffer;
    try {
      if (!job.printer_json) throw new Error('Select a configured printer before retrying.');
      bytes = job.bytes ?? (await driver.render(job));
      if (!job.bytes) db.prepare('UPDATE print_jobs SET bytes=? WHERE id=?').run(bytes, id);
    } catch (error) {
      db.prepare(
        "UPDATE print_jobs SET status='failed',safe_to_retry=1,failure_class='unsupported',failure_detail=?,updated_at=datetime('now') WHERE id=?",
      ).run(error instanceof Error ? error.message : 'Preparation failed', id);
      return;
    }
    let pulse = false;
    if (job.drawer_key) {
      pulse =
        db
          .prepare(
            "INSERT OR IGNORE INTO print_drawer_claims(tenant_id,payment_key,job_id,claimed_at) VALUES(?,?,?,datetime('now'))",
          )
          .run(job.tenant_id, job.drawer_key, id).changes === 1;
      if (pulse) db.prepare('UPDATE print_jobs SET drawer_claimed=1 WHERE id=?').run(id);
    }
    let result: DispatchResult;
    try {
      result = await driver.send(
        JSON.parse(job.printer_json!),
        pulse ? appendCashDrawerPulse(bytes) : bytes,
      );
    } catch (error) {
      result = {
        ok: false,
        detail: error instanceof Error ? error.message : 'Transport interrupted',
        submission: 'unknown',
      };
    }
    const safe = result.submission === 'not_submitted';
    const failure = result.ok ? null : result.failureClass || classifyPrintFailure(result.detail);
    const retry =
      !result.ok &&
      safe &&
      job.attempt_count < 3 &&
      ['offline', 'queue_unavailable', 'spooler_error'].includes(failure!);
    const next = retry
      ? new Date(Date.now() + job.attempt_count * 3000).toISOString().replace('T', ' ').slice(0, 19)
      : null;
    const updated = db
      .prepare(`UPDATE print_jobs SET status=?,safe_to_retry=?,failure_class=?,failure_detail=?,spool_job_id=?,
      submitted_at=CASE WHEN ? THEN datetime('now') ELSE submitted_at END,next_attempt_at=?,updated_at=datetime('now') WHERE id=? AND status='dispatching'`)
      .run(
        result.ok ? 'submitted' : safe ? 'failed' : 'uncertain',
        safe ? 1 : 0,
        failure,
        result.ok ? null : (result.detail ?? 'Outcome is uncertain'),
        result.jobId ?? null,
        result.ok ? 1 : 0,
        next,
        id,
      );
    if (updated.changes && (!result.ok || job.document_type === 'kot')) {
      try {
        emitDomainEvent(
          result.ok ? 'kitchen.ticket_printed' : 'printer.failed',
          {
            document: job.document_type,
            order_id: String(job.order_id),
            print_job_id: job.id,
            status: result.ok ? 'submitted' : safe ? 'failed' : 'uncertain',
          },
          {
            db,
            actor: job.created_by
              ? { type: 'staff', id: job.created_by, role: null }
              : { type: 'system', id: null, role: null },
          },
        );
      } catch (error) {
        console.warn('[Print jobs] Outcome notification failed', error);
      }
    }
  } finally {
    physicalLocks.delete(key);
  }
}
export async function processPrintJobs(db: Database.Database): Promise<void> {
  if (db.inTransaction) throw new Error('Printer I/O cannot run inside a database transaction');
  const jobs = db
    .prepare(`SELECT id FROM print_jobs WHERE rowid IN (
      SELECT MIN(j.rowid) FROM print_jobs j WHERE tenant_id=? AND (status='pending' OR
        (status='failed' AND safe_to_retry=1 AND next_attempt_at IS NOT NULL AND next_attempt_at<=datetime('now')))
      AND NOT EXISTS(SELECT 1 FROM print_jobs busy WHERE busy.tenant_id=j.tenant_id
        AND busy.printer_key=j.printer_key AND busy.status='dispatching')
      GROUP BY COALESCE(printer_key,id)
    ) ORDER BY created_at,rowid LIMIT 50`)
    .all(businessScope(db)) as { id: string }[];
  await Promise.all(jobs.map((j) => processOne(db, j.id)));
}
export function startPrintWorker(): void {
  if (timer) return;
  recoverPrintJobs(getDatabase());
  const tick = () => {
    const running = Promise.resolve()
      .then(() => withDatabaseRequest(() => processPrintJobs(getDatabase())))
      .catch((e) => console.error('[Print jobs]', e.message))
      .finally(() => {
        active.delete(running);
      });
    active.add(running);
  };
  timer = setInterval(tick, 1000);
  timer.unref();
  tick();
}
export async function stopPrintWorker(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  await Promise.allSettled([...active]);
}
