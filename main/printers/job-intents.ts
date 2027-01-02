import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import type { DomainEventActor } from '../../shared/domain-events';
import { isKitchenItem } from '../../shared/order-item-status';
import { isKotItemPending } from '../../shared/print';
import { getChangeContext } from '../services/change-context';
import { routeItemsToStations, type KitchenStationSelection } from './kitchen-routing';
import {
  businessScope,
  insertJob,
  publicJob,
  type DocumentSnapshot,
  type PrintJob,
} from './job-store';
import { kotSnapshot, effectiveItems, receiptSnapshot, snapshotSettings } from './job-snapshots';
import { resolvePrinterContext } from './thermal';
import { shouldPulseForPayment } from './drawer-rules';

export function frozenPrinter(printer: any, settings: Record<string, string> = {}): any {
  const shaping =
    settings.printer_arabic_shaping === undefined
      ? undefined
      : settings.printer_arabic_shaping === 'true';
  return printer ? { ...printer, __printContext: resolvePrinterContext(printer, shaping) } : null;
}
export function enqueueKitchen(
  db: Database.Database,
  orderId: number,
  options: KitchenStationSelection & {
    items?: any[];
    operationId?: string;
    actorId?: string | null;
    manualKey?: string;
  } = {},
): PrintJob[] {
  return db.transaction(() => {
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId) as any;
    if (!order) throw Object.assign(new Error('Order not found'), { status: 404 });
    if (order.release_status !== 'released')
      throw Object.assign(new Error('Kitchen release is required before printing'), {
        status: 409,
      });
    const settings = snapshotSettings(db);
    if (settings.kot_printing_enabled === 'false')
      throw Object.assign(new Error('KOT printing is disabled'), { status: 403 });
    const stored = effectiveItems(db, orderId);
    const wanted = options.items ? new Set(options.items.map((i) => Number(i.id))) : null;
    const items = stored.filter(
      (i) =>
        (!wanted || wanted.has(Number(i.id))) && isKitchenItem(i) && isKotItemPending(i.status),
    );
    const scope = businessScope(db);
    const existing = new Map(
      items.map((i) => [
        i.id,
        db
          .prepare('SELECT job_id FROM print_job_items WHERE tenant_id=? AND item_id=?')
          .get(scope, i.id) as { job_id: string } | undefined,
      ]),
    );
    const fresh = options.manualKey ? items : items.filter((i) => !existing.get(i.id));
    const groups = routeItemsToStations(db, fresh, options);
    const jobs: PrintJob[] = [];
    for (const group of groups) {
      const ids = group.items.map((i) => Number(i.id)).sort((a, b) => a - b);
      jobs.push(
        insertJob(db, {
          operationId: options.operationId || `kitchen-items:${orderId}:${ids.join(',')}`,
          key: options.manualKey
            ? `reprint:kot:${options.manualKey}:${group.stationId ?? 'unrouted'}`
            : `kot:${orderId}:${group.stationId ?? 'unrouted'}:${ids.join(',')}`,
          snapshot: kotSnapshot(db, order, group.items, group.stationName),
          printer: frozenPrinter(group.printer, settings),
          stationId: group.stationId,
          itemIds: options.manualKey ? undefined : ids,
          actorId: options.actorId,
          error: group.routingError?.message,
        }),
      );
    }
    if (!options.manualKey) {
      for (const row of existing.values()) {
        if (!row || jobs.some((j) => j.id === row.job_id)) continue;
        const job = db
          .prepare('SELECT * FROM print_jobs WHERE id=? AND tenant_id=?')
          .get(row.job_id, scope) as PrintJob;
        if (options.stationId && job.station_id !== options.stationId) continue;
        if (
          options.stationName &&
          JSON.parse(job.snapshot_json).stationName !== options.stationName
        )
          continue;
        jobs.push(job);
      }
    }
    return jobs;
  })();
}
export function enqueueReceipt(
  db: Database.Database,
  snapshot: DocumentSnapshot,
  options: {
    operationId?: string;
    actorId?: string | null;
    manualKey?: string;
    printer?: any;
    fromPayment?: boolean;
  } = {},
): PrintJob {
  const printer =
    options.printer ??
    db
      .prepare(
        "SELECT * FROM printers WHERE is_default=1 AND connection_type IN ('usb','network') LIMIT 1",
      )
      .get();
  const original = snapshot.bill?.payment_status === 'paid' && !options.manualKey;
  const payments = receiptPayments(snapshot.bill);
  const prior = original
    ? (db
        .prepare(
          "SELECT * FROM print_jobs WHERE tenant_id=? AND bill_id=? AND document_type='receipt' AND idempotency_key LIKE ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(businessScope(db), snapshot.bill.id, `receipt:${snapshot.bill.id}:paid%`) as
        | PrintJob
        | undefined)
    : undefined;
  const previousPayments = prior ? receiptPayments(JSON.parse(prior.snapshot_json).bill) : [];
  if (prior && JSON.stringify(previousPayments) === JSON.stringify(payments)) return prior;
  const paymentIdentity = createHash('sha256').update(JSON.stringify(payments)).digest('hex');
  const newPayments =
    JSON.stringify(payments.slice(0, previousPayments.length)) === JSON.stringify(previousPayments)
      ? payments.slice(previousPayments.length)
      : [];
  const historical = original && !options.fromPayment && hasReceiptHistory(db, snapshot.bill);
  const pulseSetting = snapshot.settings.cash_drawer_pulse_enabled;
  const drawerEnabled =
    pulseSetting === undefined ? printer?.cash_drawer_pulse_enabled === 1 : pulseSetting === 'true';
  const eligible =
    original &&
    !historical &&
    drawerEnabled &&
    shouldPulseForPayment(
      { ...snapshot.bill, payment_details: newPayments },
      db,
      snapshot.settings,
    );
  return insertJob(db, {
    operationId: options.operationId || `bill:${snapshot.bill?.id || snapshot.order.id}`,
    key: options.manualKey
      ? `reprint:receipt:${options.manualKey}`
      : `receipt:${snapshot.bill?.id || `order-${snapshot.order.id}`}:${
          original
            ? `paid:${paymentIdentity}`
            : `items:${(snapshot.order.items ?? [])
                .map((i: any) => i.id)
                .sort()
                .join(',')}`
        }`,
    snapshot,
    printer: frozenPrinter(printer, snapshot.settings),
    actorId: options.actorId,
    drawerKey: eligible ? `payment:bill:${snapshot.bill.id}:${paymentIdentity}` : undefined,
    error: printer ? undefined : 'No default host printer configured. Check Settings > Printers.',
    reviewReason: historical
      ? 'This receipt has earlier print history. Check paper before explicitly reprinting; its drawer action will not be repeated.'
      : undefined,
  });
}
function receiptPayments(bill: any): unknown[] {
  try {
    const payments =
      typeof bill?.payment_details === 'string'
        ? JSON.parse(bill.payment_details)
        : bill?.payment_details;
    return Array.isArray(payments) ? payments : [];
  } catch {
    return [];
  }
}
export function hasReceiptHistory(db: Database.Database, bill: any): boolean {
  return (
    !!bill?.printed_at ||
    !!(bill?.id && db.prepare('SELECT 1 FROM print_logs WHERE bill_id=? LIMIT 1').get(bill.id))
  );
}
export function persistAutomaticPrintIntent(
  db: Database.Database,
  event: {
    type: string;
    data: Record<string, unknown>;
    actor: DomainEventActor;
  },
): void {
  const context = getChangeContext();
  const settings = snapshotSettings(db);
  const actorId = event.actor.type === 'staff' ? event.actor.id : null;
  const sourceOperation = context?.request?.get('Idempotency-Key') || context?.correlationId;
  if (event.type === 'bill.payment_recorded' || event.type === 'bill.paid') {
    if (
      context?.request?.get('x-print-receipt') !== 'true' ||
      context.request.get('x-print-host') !== 'true'
    )
      return;
    const bill = db.prepare('SELECT * FROM bills WHERE id=?').get(event.data.entity_id) as any;
    if (!bill || bill.payment_status !== 'paid') return;
    const { getOrderWithItems } = require('../routes/bills');
    const order = getOrderWithItems(db, bill.order_id, bill.id);
    enqueueReceipt(db, receiptSnapshot(db, order, bill), {
      actorId,
      operationId: sourceOperation,
      fromPayment: true,
    });
    return;
  }
  const serverApp = context?.source === 'server_app';
  if (serverApp && settings.server_app_bill_printing_enabled === 'true') {
    const orderId = Number(event.data.order_id ?? event.data.entity_id);
    const { getOrderWithItems } = require('../routes/bills');
    const order = getOrderWithItems(db, orderId);
    if (order?.release_status === 'released') {
      const bill = db
        .prepare('SELECT * FROM bills WHERE order_id=? ORDER BY id DESC LIMIT 1')
        .get(orderId) as any;
      const running = bill ?? {
        ...order,
        id: 0,
        bill_number: order.order_number,
        order_id: order.id,
        paid_amount: 0,
        balance: order.total,
        payment_status: 'unpaid',
        payment_details: null,
      };
      enqueueReceipt(db, receiptSnapshot(db, order, running), {
        actorId,
        operationId: sourceOperation,
      });
    }
  }
  const hostRequest = context?.request?.get('x-print-host') === 'true';
  const release =
    event.type === 'order.released' ||
    event.type === 'channel_order.accepted' ||
    context?.source === 'api' ||
    context?.source === 'qr';
  if (
    (!serverApp && settings.auto_print_kot !== 'true') ||
    (!release && !serverApp && !hostRequest)
  )
    return;
  if (settings.kot_printing_enabled === 'false') return;
  const orderId = Number(event.data.order_id ?? event.data.entity_id);
  const order = db.prepare('SELECT release_status FROM orders WHERE id=?').get(orderId) as any;
  if (order?.release_status !== 'released') return;
  const addedIds = Array.isArray(event.data.item_ids)
    ? new Set(event.data.item_ids.map(Number))
    : null;
  const items = addedIds
    ? effectiveItems(db, orderId).filter((item) => addedIds.has(Number(item.id)))
    : undefined;
  enqueueKitchen(db, orderId, { actorId, operationId: sourceOperation, items });
}

export function enqueueKitchenRelease(
  db: Database.Database,
  orderId: number | string,
  itemIds?: number[],
  enabled = true,
) {
  const settings = snapshotSettings(db);
  if (!enabled || settings.auto_print_kot !== 'true' || settings.kot_printing_enabled === 'false')
    return [];
  const items = itemIds
    ? effectiveItems(db, orderId).filter((i) => itemIds.includes(Number(i.id)))
    : undefined;
  return enqueueKitchen(db, Number(orderId), { items }).map(publicJob);
}
