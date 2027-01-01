import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { getDatabase, now } from '../db';
import { requirePermission } from '../services/authorization';
import { requireRole } from '../middleware/security';
import { recordAudit } from '../services/audit-log';
import { asyncHandler } from '../middleware/async-handler';
import { getHttpRequestSignal } from '../shutdown';
import { detectConnectedPrinters, type PrinterInfo } from '../printers/thermal';
import { resolvePrinterProfile } from '../printers/profiles';
import { getPrinterStatus } from './printer-diagnostics';
import {
  assignmentConfig,
  type AssignmentPrinter,
  type AssignmentIssue,
} from '../printers/assignment-config';

export const printerAssignmentRoutes = Router();
printerAssignmentRoutes.use(
  requireRole('owner', 'manager'),
  requirePermission('printers.manage'),
  requirePermission('kitchen.stations.manage'),
);
type Destination = { printerId: string } | { windowsQueue: string };
const invalid = (message: string) => Object.assign(new Error(message), { status: 422 });

async function availability(
  printers: AssignmentPrinter[],
  signal: AbortSignal | undefined,
  refresh: boolean,
) {
  let detected: PrinterInfo[] | null = null;
  if (refresh) {
    try {
      detected = await detectConnectedPrinters(signal);
    } catch {
      detected = null;
    }
  }
  const statuses = await Promise.all(
    printers.map(async (p) => {
      if (!refresh) return { printer_id: p.id, state: 'configured' };
      if (p.connection_type === 'usb') {
        const queue = detected?.find((q) => q.name.toLowerCase() === p.name.toLowerCase());
        return {
          printer_id: p.id,
          state:
            detected === null
              ? 'unknown'
              : !queue
                ? 'unavailable'
                : queue.status === 'offline'
                  ? 'offline'
                  : 'available',
        };
      }
      try {
        const result = await getPrinterStatus(
          {
            ...p,
            connection_type: 'network',
            ip_address: p.ip_address ?? null,
            port: p.port ?? null,
          },
          signal,
        );
        if (result.connection_type !== 'network') return { printer_id: p.id, state: 'unknown' };
        return {
          printer_id: p.id,
          state: !result.reachable
            ? 'unavailable'
            : result.cause
              ? 'offline'
              : result.answered && result.online === true
                ? 'available'
                : 'unknown',
        };
      } catch {
        return { printer_id: p.id, state: 'unknown' };
      }
    }),
  );
  return { detected: detected ?? [], detectionSucceeded: detected !== null, statuses };
}
printerAssignmentRoutes.get(
  '/',
  asyncHandler(async (req, res) => {
    const config = assignmentConfig(getDatabase());
    const diagnostics = await availability(
      config.printers,
      getHttpRequestSignal(req),
      req.query.refresh === '1',
    );
    res.json({ ...assignmentConfig(getDatabase(), diagnostics.detected), ...diagnostics });
  }),
);
printerAssignmentRoutes.put(
  '/',
  asyncHandler(async (req, res) => {
    try {
      if (!Array.isArray(req.body?.stations))
        throw invalid('Provide the active kitchen station assignments');
      const detected = await detectConnectedPrinters(getHttpRequestSignal(req)).catch(() => null);
      const db = getDatabase();
      const result = db.transaction(() => {
        const current = assignmentConfig(db);
        if (req.body.tenant_id !== current.tenant_id)
          throw Object.assign(new Error('The store changed. Refresh the printer assignments.'), {
            status: 409,
          });
        const ids = req.body.stations.map((s: { stationId?: unknown }) => s?.stationId);
        if (
          ids.length !== current.stations.length ||
          new Set(ids).size !== ids.length ||
          current.stations.some((s) => !ids.includes(s.id))
        )
          throw Object.assign(new Error('Kitchen stations changed. Refresh the assignments.'), {
            status: 409,
          });
        function resolve(value: Destination): AssignmentPrinter {
          if (!value || typeof value !== 'object')
            throw invalid('Select an explicit printer for every destination');
          let printer: AssignmentPrinter | undefined;
          if ('printerId' in value && typeof value.printerId === 'string')
            printer = current.printers.find((p) => p.id === value.printerId);
          else if ('windowsQueue' in value && typeof value.windowsQueue === 'string') {
            const queue = detected?.find((q) => q.name === value.windowsQueue);
            if (!queue || queue.compatibility === 'driver_only')
              throw invalid('Select an available registered ESC/POS Windows queue');
            printer = current.printers.find(
              (p) =>
                p.connection_type === 'usb' && p.name.toLowerCase() === queue.name.toLowerCase(),
            );
            if (!printer) {
              const id = randomUUID();
              const profile = resolvePrinterProfile({
                name: queue.name,
                model: queue.model,
                profile_id: queue.profileId,
              });
              db.prepare(
                "INSERT INTO printers(id,name,connection_type,is_default,paper_width,profile_id,created_at,updated_at) VALUES(?,?,'usb',0,?,?,?,?)",
              ).run(
                id,
                queue.name,
                queue.paperWidth || profile.defaultPaperWidth,
                profile.id,
                now(),
                now(),
              );
              printer = db
                .prepare('SELECT * FROM printers WHERE id=?')
                .get(id) as AssignmentPrinter;
              current.printers.push(printer);
              recordAudit({
                action: 'printer.created',
                entityId: id,
                entityName: queue.name,
                details: { connection_type: 'usb' },
              });
            }
          }
          if (!printer) throw invalid('The selected host printer is not registered');
          if (
            printer.connection_type === 'usb' &&
            detected &&
            !detected.some((q) => q.name.toLowerCase() === printer!.name.toLowerCase())
          )
            throw invalid(`Windows queue is missing: ${printer.name}`);
          return printer;
        }
        const customer = resolve(req.body.customer);
        db.prepare(
          'UPDATE printers SET is_default=CASE WHEN id=? THEN 1 ELSE 0 END,updated_at=?',
        ).run(customer.id, now());
        for (const item of req.body.stations) {
          const p = resolve(item.destination);
          db.prepare('UPDATE kitchen_stations SET printer_id=?,updated_at=? WHERE id=?').run(
            p.id,
            now(),
            item.stationId,
          );
          recordAudit({
            action: 'kitchen_station.updated',
            entityId: item.stationId,
            details: { printer_id: p.id },
          });
        }
        const saved = assignmentConfig(db, detected ?? []);
        if (saved.issues.some((i) => i.severity === 'error'))
          throw Object.assign(invalid('Resolve the printer routing errors before saving'), {
            issues: saved.issues,
          });
        recordAudit({
          action: 'printer.default_changed',
          entityId: customer.id,
          entityName: customer.name,
        });
        return saved;
      })();
      res.json({
        ...result,
        saved: true,
        configurationVerified: true,
        queueDetectionSucceeded: detected !== null,
      });
    } catch (error) {
      const e = error as { status?: number; message?: string; issues?: AssignmentIssue[] };
      res.status(e.status ?? 500).json({
        error: e.status ? e.message : 'Printer assignments could not be saved',
        issues: e.issues ?? [],
      });
    }
  }),
);
