import { Router, Request, Response } from 'express';
import {
  constructInvoiceNumber,
  getCurrentInvoiceSequenceContext,
  getDatabase,
  verifyPinAsync,
} from '../db';
import { dayBoundsInTimezone } from '../../shared/business-date';
import {
  authRateLimit,
  checkPinRateLimit,
  clearPinRateLimit,
  isPinRateLimited,
  normalizeIpForPinRateLimit,
  withPinVerificationLock,
} from '../middleware/security';
import { asyncHandler } from '../middleware/async-handler';
import {
  bindOwnerPinAuthorization,
  createOwnerPinAuthorization,
  validateOwnerPinAuthorization,
} from '../services/owner-pin-authorization';
import { getOrderWithItems } from './bills';

const router = Router();
const OPERATION_PATTERN = /^[a-z][a-z0-9]*(?:[._:-][a-z0-9]+)*$/;
const PIN_PATTERN = /^\d{4}$/;

interface AuthenticatedUser {
  userId?: string;
  jti?: string;
}

interface OwnerPinCandidate {
  id: string;
  pin_hash: string;
}

router.post(
  '/authorize',
  authRateLimit(),
  asyncHandler(async (req: Request, res: Response) => {
    const user = (req as Request & { user?: AuthenticatedUser }).user;
    if (
      typeof user?.userId !== 'string' ||
      !user.userId ||
      typeof user.jti !== 'string' ||
      !user.jti
    ) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const authenticatedUserId = user.userId;
    const authenticatedSessionId = user.jti;

    const { pin, operation, orderId } = req.body ?? {};
    if (
      typeof operation !== 'string' ||
      operation.length > 128 ||
      !OPERATION_PATTERN.test(operation) ||
      (orderId !== undefined && typeof orderId !== 'string' && typeof orderId !== 'number') ||
      (typeof orderId === 'number' && (!Number.isSafeInteger(orderId) || orderId < 1)) ||
      (orderId !== undefined && String(orderId).trim().length === 0) ||
      (orderId !== undefined && String(orderId).length > 128)
    ) {
      res.status(400).json({ error: 'Invalid authorization request' });
      return;
    }

    const clientIp = normalizeIpForPinRateLimit(req.ip || req.socket.remoteAddress || 'unknown');
    const rateLimitKey = `pin:${clientIp}:owner-authorization`;
    const tenant = getDatabase();
    const result = await withPinVerificationLock(rateLimitKey, async () => {
      if (isPinRateLimited(rateLimitKey)) {
        return { status: 429, error: 'Too many PIN attempts. Try again later.' } as const;
      }

      let verifiedOwnerId: string | null = null;
      if (typeof pin === 'string' && PIN_PATTERN.test(pin)) {
        const owners = tenant
          .prepare(
            "SELECT id, pin_hash FROM users WHERE role = 'owner' AND is_active = 1 AND pin_hash IS NOT NULL",
          )
          .all() as OwnerPinCandidate[];
        for (const owner of owners) {
          if (await verifyPinAsync(owner.pin_hash, pin)) {
            verifiedOwnerId = owner.id;
            break;
          }
        }
      }

      if (!verifiedOwnerId) {
        checkPinRateLimit(rateLimitKey);
        const locked = isPinRateLimited(rateLimitKey);
        return {
          status: locked ? 429 : 403,
          error: locked ? 'Too many PIN attempts. Try again later.' : 'Invalid Owner PIN',
        } as const;
      }

      clearPinRateLimit(rateLimitKey);
      const grant = createOwnerPinAuthorization(
        {
          userId: authenticatedUserId,
          sessionId: authenticatedSessionId,
          operation,
          ...(operation === 'order.cancel' ? { tenant } : {}),
          ...(orderId !== undefined ? { orderId: String(orderId) } : {}),
        },
        verifiedOwnerId,
      );
      return { status: 200, grant } as const;
    });

    if (!('grant' in result) || !result.grant) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({
      authorization: result.grant.token,
      expiresAt: result.grant.expiresAt,
      todayDate: getCurrentInvoiceSequenceContext(getDatabase()).todayDate,
    });
  }),
);

router.post(
  '/lookup-invoice',
  asyncHandler(async (req: Request, res: Response) => {
    const user = (req as Request & { user?: AuthenticatedUser }).user;
    if (
      typeof user?.userId !== 'string' ||
      !user.userId ||
      typeof user.jti !== 'string' ||
      !user.jti
    ) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const { authorization, sequenceNumber, operation } = req.body ?? {};
    if (
      typeof authorization !== 'string' ||
      typeof sequenceNumber !== 'string' ||
      typeof operation !== 'string'
    ) {
      res.status(400).json({ error: 'Invalid invoice lookup request' });
      return;
    }

    const rawSequence = sequenceNumber.trim();
    if (!/^[0-9]+$/.test(rawSequence)) {
      res.status(400).json({ error: 'Enter a positive numeric invoice sequence number' });
      return;
    }
    const parsedSequence = Number(rawSequence);
    if (
      !Number.isSafeInteger(parsedSequence) ||
      parsedSequence <= 0 ||
      parsedSequence > 999999999
    ) {
      res.status(400).json({ error: 'Enter a positive numeric invoice sequence number' });
      return;
    }
    if (!['order.edit', 'order.cancel'].includes(operation)) {
      res.status(403).json({ error: 'This authorization does not allow order lookup' });
      return;
    }

    const authContext = {
      userId: user.userId,
      sessionId: user.jti,
      operation,
      ...(operation === 'order.cancel' ? { tenant: getDatabase() } : {}),
    };
    if (!validateOwnerPinAuthorization(authorization, authContext)) {
      res.status(403).json({
        error: 'Valid Owner authorization is required',
        code: 'owner_authorization_invalid',
      });
      return;
    }

    let db: ReturnType<typeof getDatabase>;
    let completeInvoiceNumber: string;
    let todayDate: string;
    try {
      db = getDatabase();
      const constructed = constructInvoiceNumber(parsedSequence, db);
      completeInvoiceNumber = constructed.completeInvoiceNumber;
      todayDate = constructed.todayDate;
    } catch (error: unknown) {
      console.error('[Owner PIN] Invoice sequence construction failed', error);
      res.status(500).json({ error: 'Unable to construct the invoice number' });
      return;
    }
    const context = getCurrentInvoiceSequenceContext(db);
    const bounds = dayBoundsInTimezone(todayDate, context.timezone, context.startTime);
    if (!bounds) {
      res.status(500).json({ error: "Unable to resolve today's business date" });
      return;
    }
    const [startTimestamp, endTimestamp] = bounds;
    let bills: any[];
    try {
      bills = db
        .prepare('SELECT * FROM bills WHERE bill_number = ? AND created_at >= ? AND created_at < ?')
        .all(completeInvoiceNumber, startTimestamp, endTimestamp) as any[];
    } catch (error: unknown) {
      console.error('[Owner PIN] Invoice bill query failed', error);
      res.status(500).json({ error: 'Unable to search invoices for today' });
      return;
    }
    const retiredCount = db
      .prepare(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'retired_bill_numbers'",
      )
      .get() as { count: number };
    const retired = retiredCount.count
      ? db
          .prepare('SELECT 1 AS found FROM retired_bill_numbers WHERE bill_number = ?')
          .get(completeInvoiceNumber)
      : undefined;

    if (bills.length > 1 || (bills.length === 1 && retired)) {
      res.status(409).json({
        error: 'Invoice number is ambiguous. Choose a different invoice number.',
      });
      return;
    }
    if (bills.length === 0) {
      if (retired) {
        res.status(410).json({
          code: 'order_already_cancelled',
          error: 'This invoice number belongs to a cancelled or voided invoice.',
        });
      } else {
        res.status(404).json({
          error: `No invoice ${completeInvoiceNumber} exists for today (${todayDate}).`,
        });
      }
      return;
    }

    const bill = bills[0];
    const order = getOrderWithItems(db, Number(bill.order_id), Number(bill.id));
    if (!order) {
      res.status(404).json({ error: 'Order not found for this invoice' });
      return;
    }
    if (order.status === 'cancelled' || order.status === 'voided') {
      res
        .status(409)
        .json({
          code: 'order_already_cancelled',
          error: 'This invoice belongs to a cancelled order.',
        });
      return;
    }

    if (!bindOwnerPinAuthorization(authorization, authContext, String(order.id))) {
      res.status(403).json({
        error: 'Valid Owner authorization is required',
        code: 'owner_authorization_invalid',
      });
      return;
    }

    res.json({
      invoiceNumber: bill.bill_number,
      order: {
        id: String(order.id),
        orderNumber: order.order_number,
        date: order.created_at,
        status: order.status,
        items: (order.items || []).map((item: any) => ({
          id: String(item.id),
          name: item.product_name,
          quantity: Number(item.quantity || 0),
          unitPrice: Number(item.unit_price || item.price || 0),
          total: Number(item.subtotal || item.line_total || 0),
          status: item.status,
        })),
      },
      bill: {
        id: String(bill.id),
        subtotal: Number(bill.subtotal || 0),
        discountAmount: Number(bill.discount_amount || 0),
        taxAmount: Number(bill.tax_amount || 0),
        total: Number(bill.total || 0),
        paidAmount: Number(bill.paid_amount || 0),
        balance: Number(bill.balance || 0),
        paymentStatus: bill.payment_status || 'unpaid',
      },
    });
  }),
);

export { router as ownerPinRoutes };
