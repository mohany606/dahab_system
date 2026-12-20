import { createHash } from 'crypto';
import { Router, Request, Response } from 'express';
import { getDatabase, now, recordOrderAudit, withTxn } from '../db';
import { getCurrencyMinorUnitFactor } from '../countries';
import { cancelOrderItemAndRestoreStock, orderWriteRateLimit, type OrderItemRow } from './orders';
import { requirePermission } from '../services/authorization';
import { createRefund, getRefundableBalance, getTenantCurrency } from '../services/refund';
import {
  consumeOwnerPinAuthorization,
  validateOwnerPinAuthorization,
} from '../services/owner-pin-authorization';
import { releaseTableIfUnoccupied } from '../services/orders';
import { getOpenSession } from '../services/shift-session-gate';
import { isUnreleasedOrderRow } from '../services/scheduled-orders';
import { notifyKdsUpdate } from '../services/kds';

const router = Router();
const MAX_REASON_LENGTH = 500;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const ACTIVE_ITEM_STATUSES = ['cancelled', 'voided', 'void_adjustment', 'refunded'];

type Database = ReturnType<typeof getDatabase>;

interface CancellationOrderRow extends Record<string, unknown> {
  id: number;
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
  bill: CancellationBillRow;
  items: OrderItemRow[];
  refundAmountMinor: number;
  currency: string;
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

function parseCashPaymentDetails(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  let payments: unknown;
  try {
    payments = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(payments) || payments.length !== 1) return null;
  const payment = payments[0] as { method?: unknown; amount?: unknown } | null;
  if (!payment || payment.method !== 'cash') return null;
  const amount = Number(payment.amount);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

function getCancellationSnapshot(
  db: Database,
  orderId: string,
  actorId: string,
): CancellationSnapshot {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as
    CancellationOrderRow | undefined;
  if (!order) throw httpError('Order not found', 404);
  if (order.status === 'cancelled' || order.status === 'voided') {
    throw httpError('Order has already been cancelled', 409, 'order_already_cancelled');
  }

  const bills = db
    .prepare('SELECT * FROM bills WHERE order_id = ? ORDER BY id')
    .all(orderId) as CancellationBillRow[];
  if (bills.length !== 1 || bills[0].split_group_id) {
    throw httpError('Cancellation requires one unsplit bill', 409, 'unsupported_order_billing');
  }
  const bill = bills[0];
  const currency = getTenantCurrency(db);
  const minorFactor = getCurrencyMinorUnitFactor(currency);
  const paidMinor = Math.round(Number(bill.paid_amount || 0) * minorFactor);
  const totalMinor = Math.round(Number(bill.total || 0) * minorFactor);
  const balanceMinor = Math.round(Number(bill.balance || 0) * minorFactor);
  if (![paidMinor, totalMinor, balanceMinor].every(Number.isSafeInteger)) {
    throw httpError('Bill amounts are invalid', 409, 'unsupported_order_billing');
  }

  const refundSummary = db
    .prepare(
      `
      SELECT COUNT(*) AS count, COALESCE(SUM(amount_cents), 0) AS refunded
      FROM refunds WHERE bill_id = ?
    `,
    )
    .get(bill.id) as { count: number; refunded: number };
  const hasCorrection = db
    .prepare(
      `
      SELECT 1 FROM order_audit_log
      WHERE order_id = ? AND action = 'paid_order_edit_adjusted'
      LIMIT 1
    `,
    )
    .get(orderId);

  let refundAmountMinor = 0;
  let cashSessionId: number | null = null;
  if (bill.payment_status === 'unpaid' && paidMinor === 0 && Number(refundSummary.count) === 0) {
    if (Number(refundSummary.refunded) !== 0) {
      throw httpError('Order bill has prior refunds', 409, 'unsupported_order_billing');
    }
  } else if (bill.payment_status === 'paid') {
    if (
      Number(refundSummary.count) !== 0 ||
      Number(refundSummary.refunded) !== 0 ||
      hasCorrection ||
      totalMinor <= 0 ||
      paidMinor !== totalMinor ||
      balanceMinor !== 0
    ) {
      throw httpError(
        'Paid cancellation requires an uncorrected, fully paid invoice with no prior refunds',
        409,
        'unsupported_paid_order',
      );
    }
    const paymentAmount = parseCashPaymentDetails(bill.payment_details);
    if (paymentAmount === null || Math.round(paymentAmount * minorFactor) !== paidMinor) {
      throw httpError(
        'Paid cancellation supports one full cash payment only',
        409,
        'cash_refund_required',
      );
    }
    const refundable = getRefundableBalance(db, bill.id, currency);
    if (refundable.refundableCents !== paidMinor) {
      throw httpError('Invoice refundable amount has changed', 409, 'unsupported_paid_order');
    }
    const session = getOpenSession(db, actorId);
    if (!session) {
      throw httpError(
        'An active cash session is required for a cash refund',
        409,
        'cash_session_required',
      );
    }
    cashSessionId = session.id;
    refundAmountMinor = refundable.refundableCents;
  } else {
    throw httpError(
      'Cancellation does not support partial payments or previously refunded invoices',
      409,
      'unsupported_order_billing',
    );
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
        refundSummary,
        hasCorrection: Boolean(hasCorrection),
        lastAuditId: Number(lastAudit.id),
        cashSessionId,
      }),
    )
    .digest('hex');

  return {
    order,
    bill,
    items,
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
  return { userId: actorId, sessionId, operation: 'order.cancel', orderId };
}

router.post(
  '/:orderId/cancel/preview',
  orderWriteRateLimit,
  requirePermission('orders.status.update'),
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
        const state = getCancellationSnapshot(db, orderId, actorId);
        const context = authorizationContext(req, actorId, orderId);
        const grant = validateOwnerPinAuthorization(authorization, context);
        if (!grant) throw httpError('Valid Owner authorization is required', 403);
        const owner = db
          .prepare("SELECT id FROM users WHERE id = ? AND role = 'owner' AND is_active = 1")
          .get(grant.ownerId);
        if (!owner) throw httpError('The authorizing Owner is no longer active', 403);
        const minorFactor = getCurrencyMinorUnitFactor(state.currency);
        return {
          orderId,
          invoiceNumber: state.bill.bill_number,
          paymentStatus: state.bill.payment_status,
          refundAmount: state.refundAmountMinor / minorFactor,
          refundAmountMinor: state.refundAmountMinor,
          currency: state.currency,
          previewFingerprint: state.previewFingerprint,
        };
      });
      return res.json(preview);
    } catch (error: unknown) {
      const details = getRouteErrorDetails(error);
      res.locals.postHogError = error;
      return res.status(details.statusCode || 500).json({
        error: details.statusCode ? details.message : 'Unable to preview order cancellation',
        ...(details.code ? { code: details.code } : {}),
      });
    }
  },
);

router.post(
  '/:orderId/cancel',
  orderWriteRateLimit,
  requirePermission('orders.status.update'),
  (req: Request, res: Response) => {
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

      let cancellationApplied = false;
      const result = withTxn(() => {
        const transactionReplay = cancellationReplay(db, actorId, idempotencyKey, requestHash);
        if (transactionReplay) return transactionReplay;

        const state = getCancellationSnapshot(db, orderId, actorId);
        const context = authorizationContext(req, actorId, orderId);
        const grant = validateOwnerPinAuthorization(authorization, context);
        if (!grant) throw httpError('Valid Owner authorization is required', 403);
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
        if (!owner) throw httpError('The authorizing Owner is no longer active', 403);

        const consumed = consumeOwnerPinAuthorization(authorization, context);
        if (!consumed || consumed.ownerId !== owner.id) {
          throw httpError('Valid Owner authorization is required', 403);
        }

        const timestamp = now();
        const reasonText = typeof reason === 'string' && reason.trim() ? reason.trim() : null;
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

        let refund: Record<string, unknown> | null = null;
        if (state.refundAmountMinor > 0) {
          const refundIdempotencyKey = `order-cancel-${createHash('sha256')
            .update(`${actorId}:${idempotencyKey}`)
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
            amountCents: state.refundAmountMinor,
            method: 'cash',
            reason: reasonText || 'Order cancelled',
            shiftId: String(state.cashSessionId),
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
          refund = refundResult.refund as Record<string, unknown>;
        } else {
          const billUpdate = db.prepare(`
            UPDATE bills SET payment_status = 'cancelled', updated_at = ?
            WHERE id = ? AND payment_status = 'unpaid' AND COALESCE(paid_amount, 0) = 0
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
            invoice_number: state.bill.bill_number,
            bill_id: state.bill.id,
            refund_amount_minor: state.refundAmountMinor,
            ...(refund?.id != null ? { refund_id: refund.id } : {}),
            ...(state.cashSessionId != null ? { cash_session_id: state.cashSessionId } : {}),
            ...(reasonText ? { reason: reasonText } : {}),
          },
        });

        const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
        const bill = db.prepare('SELECT * FROM bills WHERE id = ?').get(state.bill.id);
        const response = {
          order,
          invoiceNumber: state.bill.bill_number,
          bill,
          refund,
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

      if (cancellationApplied) notifyKdsUpdate();
      return res.json(result);
    } catch (error: unknown) {
      const details = getRouteErrorDetails(error);
      res.locals.postHogError = error;
      return res.status(details.statusCode || 500).json({
        error: details.statusCode ? details.message : 'Unable to cancel order',
        ...(details.code ? { code: details.code } : {}),
        ...(details.diagnosticCode ? { diagnosticCode: details.diagnosticCode } : {}),
      });
    }
  },
);

export { router as orderCancellationRoutes };
