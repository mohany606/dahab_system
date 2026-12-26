import { createHash, randomUUID } from 'crypto';
import { Router, Request, Response } from 'express';
import { getDatabase, now, recordOrderAudit, withTxn } from '../db';
import { getCurrencyMinorUnitFactor } from '../countries';
import { cancelOrderItemAndRestoreStock, orderWriteRateLimit, type OrderItemRow } from './orders';
import { requirePermission } from '../services/authorization';
import { createRefund, getRefundableBalance, getTenantCurrency } from '../services/refund';
import {
  finalizeOwnerPinAuthorization,
  releaseOwnerPinAuthorization,
  reserveOwnerPinAuthorization,
  validateOwnerPinAuthorization,
} from '../services/owner-pin-authorization';
import { releaseTableIfUnoccupied } from '../services/orders';
import {
  getOpenSession,
  requireOpenSessionForCashTender,
  NO_CASH_SESSION_ID,
  isCashTender,
} from '../services/shift-session-gate';
import { isUnreleasedOrderRow } from '../services/scheduled-orders';
import { notifyKdsUpdate, notifyOrderUpdated } from '../services/kds';

const router = Router();
const MAX_REASON_LENGTH = 500;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const ACTIVE_ITEM_STATUSES = ['cancelled', 'voided', 'void_adjustment', 'refunded'];

type Database = ReturnType<typeof getDatabase>;

interface CancellationOrderRow extends Record<string, unknown> {
  id: number;
  order_number?: string | null;
  status: string;
  table_id: string | null;
  release_status?: string | null;
}

interface CancellationBillRow extends Record<string, unknown> {
  id: number;
  bill_number: string;
  split_group_id: string | null;
  total: number;
  paid_amount: number | null;
  balance: number | null;
  payment_status: string;
  payment_details: string | null;
}

interface CancellationSnapshot {
  order: CancellationOrderRow;
  bill: CancellationBillRow | null;
  items: OrderItemRow[];
  refundAmountMinor: number;
  currency: string;
  reversals: Array<{ method: string; amountCents: number }>;
  cashSessionId: number | null;
  previewFingerprint: string;
}

function httpError(message: string, statusCode: number, code?: string): Error {
  return Object.assign(new Error(message), {
    statusCode,
    ...(code ? { code } : {}),
  });
}

function getRouteErrorDetails(error: unknown): {
  statusCode?: number;
  message: string;
  code?: string;
  diagnosticCode?: string;
} {
  if (!(error instanceof Error)) return { message: 'Internal server error' };
  const details = error as Error & {
    statusCode?: unknown;
    code?: unknown;
    diagnosticCode?: unknown;
  };
  return {
    ...(typeof details.statusCode === 'number' ? { statusCode: details.statusCode } : {}),
    message: details.message,
    ...(typeof details.code === 'string' ? { code: details.code } : {}),
    ...(typeof details.diagnosticCode === 'string'
      ? { diagnosticCode: details.diagnosticCode }
      : {}),
  };
}

function parseOrderId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? String(parsed) : null;
}

function cancellationIdempotencyKey(req: Request): string {
  const supplied = req.get('Idempotency-Key')?.trim() || '';
  if (
    !supplied ||
    supplied.length > MAX_IDEMPOTENCY_KEY_LENGTH ||
    !/^[\x21-\x7e]+$/.test(supplied)
  ) {
    throw httpError('A valid Idempotency-Key header is required', 400, 'idempotency_key_invalid');
  }
  return supplied;
}

function cancellationReplay(
  db: Database,
  userId: string,
  key: string,
  requestHash: string,
): Record<string, unknown> | null {
  const prior = db
    .prepare(
      `
      SELECT request_hash, response_json
      FROM order_idempotency
      WHERE (user_id = ? OR user_id = 'legacy') AND idempotency_key = ?
      ORDER BY CASE WHEN user_id = ? THEN 0 ELSE 1 END
      LIMIT 1
    `,
    )
    .get(userId, key, userId) as { request_hash: string; response_json: string } | undefined;
  if (!prior) return null;
  if (prior.request_hash !== requestHash) {
    throw httpError(
      'Idempotency-Key was already used for a different order request',
      409,
      'idempotency_conflict',
    );
  }
  try {
    return JSON.parse(prior.response_json) as Record<string, unknown>;
  } catch {
    throw httpError('Stored cancellation response is invalid', 500);
  }
}

function reversalLines(db: Database, value: string | null, factor: number, paid: number) {
  let lines: unknown;
  try {
    lines = JSON.parse(value ?? 'null');
  } catch {
    lines = null;
  }
  const invalid = () => httpError('Invalid payment breakdown', 409, 'unsupported_paid_order');
  if (!Array.isArray(lines) || !lines.length) throw invalid();
  const totals = new Map<string, number>();
  for (const line of lines) {
    const rawMethod = line?.method;
    const amount = Math.round(Number(line?.amount) * factor);
    if (
      typeof rawMethod !== 'string' ||
      !rawMethod.trim() ||
      rawMethod.length > 60 ||
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      (!['cash', 'card', 'wallet'].includes(rawMethod) &&
        !Number.isSafeInteger(line.payment_method_id))
    )
      throw invalid();
    let method = rawMethod;
    if (rawMethod === 'custom' && Number.isSafeInteger(line.payment_method_id)) {
      const configured = db
        .prepare('SELECT name FROM payment_methods WHERE id = ?')
        .get(line.payment_method_id) as { name?: string } | undefined;
      if (configured?.name && configured.name.trim()) {
        method = configured.name.trim();
      }
    }
    if (isCashTender(db, line)) {
      method = 'cash';
    }
    totals.set(method, (totals.get(method) ?? 0) + amount);
  }
  if ([...totals.values()].reduce((a, b) => a + b, 0) !== paid) throw invalid();
  return Array.from(totals, ([method, amountCents]) => ({ method, amountCents }));
}

function getCancellationSnapshot(
  db: Database,
  orderId: string,
  actorId: string,
): CancellationSnapshot {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as
    | CancellationOrderRow
    | undefined;
  if (!order) throw httpError('Order not found', 404, 'invoice_not_found');
  if (order.status === 'cancelled' || order.status === 'voided') {
    throw httpError('Order has already been cancelled', 409, 'order_already_cancelled');
  }

  const bills = db
    .prepare('SELECT * FROM bills WHERE order_id = ? ORDER BY id')
    .all(orderId) as CancellationBillRow[];
  if (bills.length > 1 || (bills.length === 1 && bills[0].split_group_id)) {
    throw httpError('Cancellation requires one unsplit bill', 409, 'unsupported_order_billing');
  }
  const bill = bills[0] ?? null;
  const currency = getTenantCurrency(db);
  const minorFactor = getCurrencyMinorUnitFactor(currency);

  let refundSummary: { count: number; refunded: number } = { count: 0, refunded: 0 };
  let correction: { billId: number; kind: string; amount: number } | undefined;
  let reversals: CancellationSnapshot['reversals'] = [];
  let refundAmountMinor = 0;
  let cashSessionId: number | null = null;

  if (bill) {
    const paidMinor = Math.round(Number(bill.paid_amount || 0) * minorFactor);
    const totalMinor = Math.round(Number(bill.total || 0) * minorFactor);
    const balanceMinor = Math.round(Number(bill.balance || 0) * minorFactor);
    if (![paidMinor, totalMinor, balanceMinor].every(Number.isSafeInteger)) {
      throw httpError('Bill amounts are invalid', 409, 'unsupported_order_billing');
    }

    refundSummary = db
      .prepare(
        `
      SELECT COUNT(*) AS count, COALESCE(SUM(amount_cents), 0) AS refunded
      FROM refunds WHERE bill_id = ?
    `,
      )
      .get(bill.id) as { count: number; refunded: number };
    correction = db
      .prepare(
        `
      SELECT CASE WHEN json_valid(details_json) THEN json_extract(details_json, '$.bill_id') END AS billId,
        CASE WHEN json_valid(details_json) THEN json_extract(details_json, '$.adjustment_type') END AS kind,
        CASE WHEN json_valid(details_json) THEN json_extract(details_json, '$.amount_minor') END AS amount
      FROM order_audit_log
      WHERE order_id = ? AND action = 'paid_order_edit_adjusted'
      LIMIT 1
    `,
      )
      .get(orderId) as { billId: number; kind: string; amount: number } | undefined;

    if (bill.payment_status === 'unpaid' && paidMinor === 0 && Number(refundSummary.count) === 0) {
      if (Number(refundSummary.refunded) !== 0) {
        throw httpError('Order bill has prior refunds', 409, 'unsupported_order_billing');
      }
    } else if (
      bill.payment_status === 'paid' &&
      totalMinor === 0 &&
      paidMinor === 0 &&
      balanceMinor === 0 &&
      Number(refundSummary.count) === 0 &&
      Number(refundSummary.refunded) === 0
    ) {
      // Zero-total settled invoices (e.g. Free/Comp or 100% discount) cancel cleanly without a refund.
    } else if (bill.payment_status === 'paid') {
      if (
        (correction &&
          (Number(correction.billId) !== bill.id ||
            !['collect', 'refund', 'none'].includes(correction.kind))) ||
        (correction?.kind === 'refund'
          ? refundSummary.count !== 1 ||
            correction.amount !== refundSummary.refunded ||
            correction.amount <= 0
          : refundSummary.count !== 0) ||
        totalMinor <= 0 ||
        paidMinor - refundSummary.refunded !== totalMinor ||
        balanceMinor !== 0
      ) {
        throw httpError(
          'Paid cancellation requires a fully reconciled invoice',
          409,
          'unsupported_paid_order',
        );
      }
      reversals = reversalLines(db, bill.payment_details, minorFactor, paidMinor);
      if (refundSummary.refunded) {
        // Paid edits only return cash; reverse the remaining collection, not the original gross.
        if (
          reversals.length !== 1 ||
          reversals[0].method !== 'cash' ||
          !db
            .prepare(
              "SELECT 1 FROM refunds WHERE bill_id = ? AND method = 'cash' AND order_item_id IS NULL",
            )
            .get(bill.id)
        ) {
          throw httpError('Cannot reconcile prior return', 409, 'unsupported_paid_order');
        }
        reversals[0].amountCents = totalMinor;
      }
      const refundable = getRefundableBalance(db, bill.id, currency);
      if (refundable.refundableCents !== totalMinor) {
        throw httpError('Invoice refundable amount has changed', 409, 'unsupported_paid_order');
      }
      requireOpenSessionForCashTender(db, reversals, actorId);
      cashSessionId = getOpenSession(db, actorId)?.id ?? NO_CASH_SESSION_ID;
      refundAmountMinor = refundable.refundableCents;
    } else {
      throw httpError(
        'Cancellation does not support partial payments or previously refunded invoices',
        409,
        'unsupported_order_billing',
      );
    }
  }

  const items = db
    .prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id')
    .all(orderId) as OrderItemRow[];
  const addonRows = db
    .prepare(
      `
      SELECT a.* FROM order_item_addons a
      JOIN order_items i ON i.id = a.order_item_id
      WHERE i.order_id = ? ORDER BY a.order_item_id, a.id
    `,
    )
    .all(orderId);
  const lastAudit = db
    .prepare('SELECT COALESCE(MAX(id), 0) AS id FROM order_audit_log WHERE order_id = ?')
    .get(orderId) as { id: number };
  const previewFingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        order,
        bill,
        items,
        addonRows,
        currency,
        reversals,
        refundSummary,
        correction,
        lastAuditId: Number(lastAudit.id),
        cashSessionId,
      }),
    )
    .digest('hex');

  return {
    order,
    bill,
    items,
    reversals,
    refundAmountMinor,
    currency,
    cashSessionId,
    previewFingerprint,
  };
}

function authorizationContext(req: Request, actorId: string, orderId: string) {
  const sessionId = (req as Request & { user?: { jti?: string } }).user?.jti;
  if (typeof sessionId !== 'string' || !sessionId) {
    throw httpError('Authentication session is required', 401);
  }
  return { userId: actorId, sessionId, operation: 'order.cancel', orderId, tenant: getDatabase() };
}

router.post(
  '/:orderId/cancel/preview',
  orderWriteRateLimit,
  requirePermission('orders.cancel.owner-approved'),
  (req: Request, res: Response) => {
    try {
      const orderId = parseOrderId(req.params.orderId);
      if (!orderId) return res.status(400).json({ error: 'Invalid order ID' });
      const actorId = String((req as Request & { user?: { userId?: string } }).user?.userId || '');
      if (!actorId) return res.status(401).json({ error: 'Authentication required' });
      const authorization = req.body?.authorization;
      if (typeof authorization !== 'string' || !authorization) {
        return res.status(400).json({ error: 'Owner authorization is required' });
      }

      const db = getDatabase();
      const preview = withTxn(() => {
        const context = authorizationContext(req, actorId, orderId);
        const grant = validateOwnerPinAuthorization(authorization, context);
        if (!grant)
          throw httpError(
            'Valid Owner authorization is required',
            403,
            'owner_authorization_invalid',
          );
        const owner = db
          .prepare("SELECT id FROM users WHERE id = ? AND role = 'owner' AND is_active = 1")
          .get(grant.ownerId);
        if (!owner)
          throw httpError(
            'The authorizing Owner is no longer active',
            403,
            'owner_authorization_invalid',
          );
        const state = getCancellationSnapshot(db, orderId, actorId);
        const minorFactor = getCurrencyMinorUnitFactor(state.currency);
        return {
          orderId,
          orderNumber: String(state.order.order_number || ''),
          invoiceNumber: state.bill?.bill_number ?? null,
          paymentStatus: state.bill?.payment_status ?? 'unpaid',
          reversals: state.reversals.map((line) => ({ ...line, cash: isCashTender(db, line) })),
          refundAmount: state.refundAmountMinor / minorFactor,
          refundAmountMinor: state.refundAmountMinor,
          currency: state.currency,
          previewFingerprint: state.previewFingerprint,
        };
      });
      return res.json(preview);
    } catch (error: unknown) {
      const details = getRouteErrorDetails(error);
      if (!details.statusCode || details.statusCode >= 500) {
        console.error(
          '[order.cancel]',
          req.route.path,
          details.code,
          error instanceof Error ? error.stack?.split('\n').slice(1, 5) : [],
        );
      }
      res.locals.postHogError = error;
      return res.status(details.statusCode || 500).json({
        error: details.statusCode ? details.message : 'Unable to preview order cancellation',
        code: details.code?.startsWith('SQLITE_')
          ? 'transaction_failed'
          : (details.code ?? details.diagnosticCode ?? 'server_error'),
      });
    }
  },
);

router.post(
  '/:orderId/cancel',
  orderWriteRateLimit,
  requirePermission('orders.cancel.owner-approved'),
  (req: Request, res: Response) => {
    let cancellationApplied = false;
    let reversing = false;
    let reservationId: string | undefined;
    let authorizationContextValue: ReturnType<typeof authorizationContext> | undefined;
    let authorizationToken: string | undefined;
    try {
      const orderId = parseOrderId(req.params.orderId);
      if (!orderId) return res.status(400).json({ error: 'Invalid order ID' });
      const actorId = String((req as Request & { user?: { userId?: string } }).user?.userId || '');
      if (!actorId) return res.status(401).json({ error: 'Authentication required' });
      const idempotencyKey = cancellationIdempotencyKey(req);
      const body = req.body ?? {};
      const { authorization, financial_confirmation: confirmation, reason } = body;
      if (typeof authorization !== 'string' || !authorization) {
        return res.status(400).json({ error: 'Owner authorization is required' });
      }
      if (typeof reason === 'string' && reason.length > MAX_REASON_LENGTH) {
        return res.status(400).json({ error: 'reason is too long' });
      }
      if (reason !== undefined && reason !== null && typeof reason !== 'string') {
        return res.status(400).json({ error: 'reason must be a string' });
      }
      const requestHash = createHash('sha256')
        .update(JSON.stringify({ operation: 'order.cancel', orderId, body }))
        .digest('hex');
      const db = getDatabase();
      const replay = cancellationReplay(db, actorId, idempotencyKey, requestHash);
      if (replay) return res.json(replay);

      authorizationToken = authorization;
      const context = authorizationContext(req, actorId, orderId);
      authorizationContextValue = context;
      reservationId = randomUUID();
      const reserved = reserveOwnerPinAuthorization(authorization, context, reservationId);
      if (!reserved)
        throw httpError(
          'Valid Owner authorization is required',
          403,
          'owner_authorization_invalid',
        );

      const result = withTxn(() => {
        const transactionReplay = cancellationReplay(db, actorId, idempotencyKey, requestHash);
        if (transactionReplay) return transactionReplay;

        const state = getCancellationSnapshot(db, orderId, actorId);
        const grant = validateOwnerPinAuthorization(authorization, context);
        if (!grant)
          throw httpError(
            'Valid Owner authorization is required',
            403,
            'owner_authorization_invalid',
          );
        if (
          !confirmation ||
          confirmation.confirmed !== true ||
          confirmation.previewFingerprint !== state.previewFingerprint ||
          confirmation.refundAmountMinor !== state.refundAmountMinor
        ) {
          throw httpError(
            'Cancellation confirmation is missing, stale, or does not match the preview',
            409,
            'CANCELLATION_PREVIEW_STALE',
          );
        }

        const owner = db
          .prepare(
            `
            SELECT id, pin_hash FROM users
            WHERE id = ? AND role = 'owner' AND is_active = 1 AND pin_hash IS NOT NULL
          `,
          )
          .get(grant.ownerId) as { id: string; pin_hash: string } | undefined;
        if (!owner)
          throw httpError(
            'The authorizing Owner is no longer active',
            403,
            'owner_authorization_invalid',
          );

        const timestamp = now();
        const reasonText =
          typeof reason === 'string' && reason.trim() ? reason.trim() : 'Order cancelled';
        const unreleased = isUnreleasedOrderRow(state.order);
        for (const item of state.items) {
          if (item.status === 'pending') {
            cancelOrderItemAndRestoreStock(db, item, actorId, reasonText || 'Order cancelled', {
              skipStockRestore: unreleased,
            });
          }
        }
        db.prepare(
          `
          UPDATE order_items SET status = 'cancelled', updated_at = ?
          WHERE order_id = ? AND status NOT IN (?, ?, ?, ?)
        `,
        ).run(timestamp, orderId, ...ACTIVE_ITEM_STATUSES);

        const refunds: Record<string, unknown>[] = [];
        if (state.bill && state.refundAmountMinor > 0) {
          reversing = true;
          for (const [index, line] of state.reversals.entries()) {
            const refundIdempotencyKey = `order-cancel-${createHash('sha256')
              .update(`${actorId}:${idempotencyKey}:${index}`)
              .digest('hex')}`;
            const refundRequestHash = createHash('sha256')
              .update(
                JSON.stringify({
                  operation: 'order.cancel',
                  orderId,
                  billId: state.bill.id,
                  refundAmountMinor: state.refundAmountMinor,
                  idempotencyKey,
                }),
              )
              .digest('hex');
            const refundResult = createRefund(db, {
              billId: state.bill.id,
              amountCents: line.amountCents,
              method: line.method,
              reason: reasonText || 'Order cancelled',
              shiftId: state.cashSessionId ? String(state.cashSessionId) : null,
              approverId: owner.id,
              createdByUserId: actorId,
              clientIp: req.ip || req.socket.remoteAddress || '127.0.0.1',
              checkPinRateLimit: () => false,
              isPinRateLimited: () => false,
              clearPinRateLimit: () => undefined,
              idempotencyKey: refundIdempotencyKey,
              requestHash: refundRequestHash,
              preVerifiedApprover: {
                id: owner.id,
                verifiedPinHash: owner.pin_hash,
                lateRefund: true,
              },
            });
            refunds.push(refundResult.refund);
          }
          reversing = false;
        } else if (state.bill) {
          const billUpdate = db.prepare(`
            UPDATE bills SET payment_status = 'cancelled', updated_at = ?
            WHERE id = ?
              AND ((payment_status = 'unpaid' AND COALESCE(paid_amount, 0) = 0)
                OR (payment_status = 'paid' AND COALESCE(paid_amount, 0) = 0 AND COALESCE(total, 0) = 0))
          `);
          const billResult = billUpdate.run(timestamp, state.bill.id);
          if (billResult.changes !== 1) {
            throw httpError(
              'Order bill changed during cancellation',
              409,
              'CANCELLATION_PREVIEW_STALE',
            );
          }
        }

        const refund = refunds[0] ?? null;
        const orderUpdate = db.prepare(`
          UPDATE orders
          SET status = 'cancelled', cancelled_at = ?, cancellation_reason = ?, updated_at = ?
          WHERE id = ? AND status NOT IN ('cancelled', 'voided')
        `);
        if (orderUpdate.run(timestamp, reasonText, timestamp, orderId).changes !== 1) {
          throw httpError('Order changed during cancellation', 409, 'CANCELLATION_PREVIEW_STALE');
        }
        if (state.order.table_id) {
          releaseTableIfUnoccupied(db, state.order.table_id, timestamp);
        }

        recordOrderAudit(db, {
          orderId,
          actorUserId: actorId,
          action: 'status_changed',
          details: {
            from: state.order.status,
            to: 'cancelled',
            secure_cancel: true,
            initiating_cashier_id: actorId,
            authorizing_owner_id: owner.id,
            invoice_number: state.bill?.bill_number ?? null,
            bill_id: state.bill?.id ?? null,
            refund_amount_minor: state.refundAmountMinor,
            refund_ids: refunds.map((row) => row.id),
            ...(refund?.id != null ? { refund_id: refund.id } : {}),
            ...(state.cashSessionId != null ? { cash_session_id: state.cashSessionId } : {}),
            ...(reasonText ? { reason: reasonText } : {}),
          },
        });

        const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
        const bill = state.bill
          ? db.prepare('SELECT * FROM bills WHERE id = ?').get(state.bill.id)
          : null;
        const response = {
          order,
          invoiceNumber: state.bill?.bill_number ?? null,
          bill,
          refund,
          refunds,
          refundAmountMinor: state.refundAmountMinor,
          currency: state.currency,
        };
        db.prepare(
          `
          INSERT INTO order_idempotency
            (user_id, idempotency_key, request_hash, response_json, created_at)
          VALUES (?, ?, ?, ?, ?)
        `,
        ).run(actorId, idempotencyKey, requestHash, JSON.stringify(response), timestamp);
        cancellationApplied = true;
        return response;
      });

      if (cancellationApplied) {
        const finalized = finalizeOwnerPinAuthorization(authorization, context, reservationId);
        if (!finalized || finalized.ownerId !== reserved.ownerId) {
          throw new Error('Owner authorization finalization failed after cancellation commit');
        }
        if (isUnreleasedOrderRow(result.order as { release_status?: unknown })) {
          notifyOrderUpdated();
        } else {
          notifyKdsUpdate();
        }
      } else {
        releaseOwnerPinAuthorization(authorization, context, reservationId);
      }
      return res.json(result);
    } catch (error: unknown) {
      // A failed transaction must not strand a valid grant. It remains single-use
      // because only a committed cancellation reaches finalization above.
      if (
        authorizationToken &&
        authorizationContextValue &&
        reservationId &&
        !cancellationApplied
      ) {
        releaseOwnerPinAuthorization(authorizationToken, authorizationContextValue, reservationId);
      }
      const details = getRouteErrorDetails(error);
      if (!details.statusCode || details.statusCode >= 500) {
        console.error(
          '[order.cancel]',
          req.route.path,
          details.code,
          error instanceof Error ? error.stack?.split('\n').slice(1, 5) : [],
        );
      }
      res.locals.postHogError = error;
      return res.status(details.statusCode || 500).json({
        error: details.statusCode ? details.message : 'Unable to cancel order',
        code: cancellationApplied
          ? 'outcome_unknown'
          : reversing
            ? 'reversal_failed'
            : details.code?.startsWith('SQLITE_')
              ? 'transaction_failed'
              : (details.code ?? details.diagnosticCode ?? 'server_error'),
        ...(details.diagnosticCode ? { diagnosticCode: details.diagnosticCode } : {}),
      });
    }
  },
);

export { router as orderCancellationRoutes };
