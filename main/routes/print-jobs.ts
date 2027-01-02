import { Router } from 'express';
import { getDatabase, isServerBillPrintingEnabled } from '../db';
import { requirePermission, hasPermission } from '../services/authorization';
import { recordAudit } from '../services/audit-log';
import { businessScope, insertJob, jobById, publicJob } from '../printers/job-store';
import { frozenPrinter } from '../printers/job-intents';

export const printJobRoutes = Router();
printJobRoutes.use(requirePermission('printing.execute'));
const canRead = (req: any, job: { document_type: string }) =>
  job.document_type !== 'receipt' || req.user?.role !== 'server' || isServerBillPrintingEnabled();

printJobRoutes.get('/', (req, res) => {
  const activity = req.query.view === 'activity';
  if (
    activity &&
    (!['owner', 'manager'].includes((req as any).user?.role) ||
      !hasPermission((req as any).user?.userId, 'printers.manage'))
  )
    return res.status(403).json({ error: 'Printer administration permission is required' });
  const db = getDatabase();
  const rows = db
    .prepare(`SELECT * FROM print_jobs WHERE tenant_id=? ${activity ? '' : "AND status IN ('failed','uncertain')"}
    AND (?=1 OR document_type!='receipt')
    ${activity ? '' : `AND NOT EXISTS(SELECT 1 FROM print_jobs child WHERE child.parent_job_id=print_jobs.id AND child.tenant_id=print_jobs.tenant_id)`}
    ORDER BY updated_at DESC,rowid DESC LIMIT ${activity ? 50 : 20}`)
    .all(businessScope(db), canRead(req, { document_type: 'receipt' }) ? 1 : 0) as any[];
  res.json({
    jobs: rows.map((job) => ({
      ...publicJob(job),
      ...(activity
        ? {
            review_job_id:
              (
                db
                  .prepare(
                    'SELECT id FROM print_jobs WHERE tenant_id=? AND parent_job_id=? LIMIT 1',
                  )
                  .get(businessScope(db), job.id) as { id: string } | undefined
              )?.id ?? null,
          }
        : {}),
    })),
  });
});
printJobRoutes.get('/:id', (req, res) => {
  const job = jobById(getDatabase(), String(req.params.id));
  if (!job || !canRead(req, job)) return res.status(404).json({ error: 'Print job not found' });
  return res.json({ job: publicJob(job) });
});
printJobRoutes.post('/:id/retry', (req, res) => {
  const db = getDatabase();
  try {
    const job = db.transaction(() => {
      const job = jobById(db, String(req.params.id));
      if (req.body?.tenant_id && req.body.tenant_id !== businessScope(db))
        throw Object.assign(new Error('Print job not found'), { status: 404 });
      if (!job || !canRead(req, job))
        throw Object.assign(new Error('Print job not found'), { status: 404 });
      if (['pending', 'dispatching', 'submitted'].includes(job.status)) return job;
      const snapshot = JSON.parse(job.snapshot_json);
      let printer = job.printer_json ? JSON.parse(job.printer_json) : null;
      if (req.body?.printerId !== undefined) {
        if (
          !['owner', 'manager'].includes((req as any).user?.role) ||
          !hasPermission((req as any).user.userId, 'printers.manage')
        )
          throw Object.assign(
            new Error('Printer reassignment requires printer management permission'),
            { status: 403 },
          );
        const target = db
          .prepare("SELECT * FROM printers WHERE id=? AND connection_type IN ('usb','network')")
          .get(req.body.printerId);
        if (!target)
          throw Object.assign(new Error('Select a configured host printer'), { status: 422 });
        printer = frozenPrinter(target, snapshot.settings);
      }
      if (!printer)
        throw Object.assign(
          new Error('A manager must explicitly assign a configured printer before retrying'),
          { status: 422 },
        );
      if (job.status === 'uncertain') {
        const key = req.get('Idempotency-Key');
        if (req.body?.confirmCheckedPaper !== true || !key) {
          throw Object.assign(
            new Error(
              'This job may already have printed. Check paper and explicitly confirm a reprint.',
            ),
            { status: 409 },
          );
        }
        const reviewed = db
          .prepare(
            'SELECT * FROM print_jobs WHERE tenant_id=? AND parent_job_id=? ORDER BY rowid DESC LIMIT 1',
          )
          .get(businessScope(db), job.id) as typeof job | undefined;
        if (reviewed) return reviewed;
        const child = insertJob(db, {
          operationId: key,
          key: `review:${job.id}:${key}`,
          snapshot: { ...snapshot, isReprint: true },
          printer,
          stationId: job.station_id ?? undefined,
          actorId: (req as any).user.userId,
          parentJobId: job.id,
        });
        recordAudit({
          action: 'print_job.reprinted',
          entityId: child.id,
          details: { original_job_id: job.id, printer_id: printer.id },
        });
        return child;
      }
      if (job.safe_to_retry !== 1)
        throw Object.assign(new Error('The submission outcome requires paper review'), {
          status: 409,
        });
      const changedPrinter = req.body?.printerId !== undefined;
      db.prepare(`UPDATE print_jobs SET status='pending',printer_id=?,printer_json=?,printer_key=?,
        bytes=CASE WHEN ? THEN NULL ELSE bytes END,failure_class=NULL,failure_detail=NULL,next_attempt_at=NULL,
        updated_at=datetime('now') WHERE id=? AND status='failed' AND safe_to_retry=1`).run(
        printer.id,
        JSON.stringify(printer),
        printer.connection_type === 'usb'
          ? `queue:${String(printer.name).toLowerCase()}`
          : `tcp:${String(printer.ip_address).trim().toLowerCase()}:${printer.port || 9100}`,
        changedPrinter ? 1 : 0,
        job.id,
      );
      recordAudit({
        action: 'print_job.retried',
        entityId: job.id,
        details: { printer_id: printer.id, reassigned: changedPrinter },
      });
      return jobById(db, job.id)!;
    })();
    return res.json({ job: publicJob(job) });
  } catch (error: any) {
    return res
      .status(error.status ?? 500)
      .json({ error: error.status ? error.message : 'Print job recovery failed' });
  }
});
