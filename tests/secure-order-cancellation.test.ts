/**
 * Secure whole-order cancellation with isolated database coverage.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/secure-order-cancellation.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-secure-order-cancel-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return {
      app: {
        isPackaged: true,
        getPath: () => testDir,
        getVersion: () => 'test',
      },
    };
  return originalLoad.apply(this, arguments as any);
};

process.env.JWT_SECRET = 'test-secret-secure-order-cancellation';
process.env.FLO_AUTH_RATE_LIMIT_MAX = '100';

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const {
  initTestDb,
  seedCustomer,
  createApp,
  startServer,
  api,
  assertEqualOrThrow,
  assertOrThrow,
  resetCounters,
  closeDatabase,
  now,
} = require('./helpers/test-setup');
const { getJWTSecret } = require('../main/routes/auth');
const {
  constructInvoiceNumber,
  getCurrentInvoiceSequenceContext,
  recordOrderAudit,
} = require('../main/db');
const { ownerPinRoutes } = require('../main/routes/owner-pin');
const { orderCancellationRoutes } = require('../main/routes/order-cancellation');
const { orderRoutes } = require('../main/routes/orders');
const { billRoutes } = require('../main/routes/bills');
const { cashSessionRoutes } = require('../main/routes/cash-sessions');
const { cashClosureRoutes } = require('../main/routes/cash-closures');
const { reportRoutes } = require('../main/routes/reports');

const CASHIER_ID = 'cashier-cancel';
const OWNER_ID = 'owner-cancel';
const CASHIER_SESSION = 'cashier-cancel-session';

function authHeader(id: string, role: string, jti: string) {
  return {
    Authorization: `Bearer ${jwt.sign(
      { userId: id, email: `${id}@test.local`, role, jti },
      getJWTSecret(),
      { expiresIn: '1h' },
    )}`,
  };
}

function insertUser(db: any, id: string, role: string, pin?: string) {
  db.prepare(
    `
    INSERT INTO users (id, name, email, password, role, pin_hash, is_active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
  `,
  ).run(
    id,
    id,
    `${id}@test.local`,
    bcrypt.hashSync('testpass123', 4),
    role,
    pin ? bcrypt.hashSync(pin, 4) : null,
    now(),
    now(),
  );
}

function seedOrder(
  db: any,
  suffix: string,
  options: { paid?: boolean; itemStatuses?: string[]; split?: boolean } = {},
) {
  const timestamp = now();
  const itemStatuses = options.itemStatuses || ['pending'];
  const unitPrice = 100;
  const total = unitPrice * itemStatuses.length;
  const orderResult = db
    .prepare(
      `
    INSERT INTO orders (order_number, user_id, type, status, subtotal, total, created_at, updated_at)
    VALUES (?, ?, 'takeaway', ?, ?, ?, ?, ?)
  `,
    )
    .run(
      `ORD-CANCEL-${suffix}`,
      CASHIER_ID,
      options.paid ? 'preparing' : 'pending',
      total,
      total,
      timestamp,
      timestamp,
    );
  const orderId = Number(orderResult.lastInsertRowid);
  const insertItem = db.prepare(`
    INSERT INTO order_items (
      order_id, product_id, product_name, unit_price, quantity, subtotal,
      tax_amount, total, status, inventory_deducted_quantity, inventory_product_id,
      created_at, updated_at
    ) VALUES (?, 'cancel-product', 'Cancellation Product', ?, 1, ?, 0, ?, ?, 1, 'cancel-product', ?, ?)
  `);
  const itemIds: number[] = [];
  for (const status of itemStatuses) {
    const result = insertItem.run(
      orderId,
      unitPrice,
      unitPrice,
      unitPrice,
      status,
      timestamp,
      timestamp,
    );
    itemIds.push(Number(result.lastInsertRowid));
  }
  db.prepare('UPDATE products SET stock_quantity = stock_quantity - ? WHERE id = ?').run(
    itemStatuses.length,
    'cancel-product',
  );
  const paymentDetails = options.paid
    ? JSON.stringify([{ method: 'cash', amount: total, timestamp, cash_session_id: 1 }])
    : null;
  const billResult = db
    .prepare(
      `
    INSERT INTO bills (
      bill_number, order_id, subtotal, total, paid_amount, balance, payment_status,
      payment_details, paid_at, split_group_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
    )
    .run(
      `INV-CANCEL-${suffix}`,
      orderId,
      total,
      total,
      options.paid ? total : 0,
      options.paid ? 0 : total,
      options.paid ? 'paid' : 'unpaid',
      paymentDetails,
      options.paid ? timestamp : null,
      options.split ? `split-${suffix}` : null,
      timestamp,
      timestamp,
    );
  return {
    orderId,
    billId: Number(billResult.lastInsertRowid),
    invoiceNumber: `INV-CANCEL-${suffix}`,
    itemIds,
    total,
    paymentDetails,
  };
}

async function main() {
  resetCounters();
  const db = initTestDb();
  insertUser(db, CASHIER_ID, 'cashier');
  insertUser(db, OWNER_ID, 'owner', '1234');
  db.prepare(
    `
    INSERT INTO categories (id, name, sort_order) VALUES ('cancel-category', 'Cancel', 1)
  `,
  ).run();
  db.prepare(
    `
    INSERT INTO products (
      id, category_id, name, price, is_active, sort_order, track_inventory,
      stock_quantity, created_at, updated_at
    ) VALUES ('cancel-product', 'cancel-category', 'Cancellation Product', 100, 1, 1, 1, 100, ?, ?)
  `,
  ).run(now(), now());
  db.prepare(
    `
    INSERT OR REPLACE INTO settings (key, value, updated_at)
    VALUES ('one_shift_per_staff', 'false', ?)
  `,
  ).run(now());
  const sessionResult = db
    .prepare(
      `
    INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, opening_float_cents, status)
    VALUES (?, 'Cashier Cancel', ?, 5000, 'open')
  `,
    )
    .run(CASHIER_ID, now());
  const cashSessionId = Number(sessionResult.lastInsertRowid);
  db.prepare(
    `INSERT INTO role_permission_overrides (role, permission_id, effect, updated_by)
     VALUES ('cashier', 'orders.status.update', 'deny', ?)`,
  ).run(OWNER_ID);
  const unpaid = seedOrder(db, 'UNPAID');
  const paid = seedOrder(db, 'PAID', {
    paid: true,
    itemStatuses: ['pending', 'preparing'],
  });
  const rollbackPaid = seedOrder(db, 'ROLLBACK', { paid: true });
  const closedShiftPaid = seedOrder(db, 'CLOSED-SHIFT', { paid: true });
  db.prepare(
    `
    UPDATE bills SET paid_at = datetime(paid_at, '-2 days') WHERE id IN (?, ?)
  `,
  ).run(rollbackPaid.billId, closedShiftPaid.billId);
  const app = createApp({
    '/api/owner-pin': ownerPinRoutes,
    '/api/orders': orderCancellationRoutes,
    '/api/bills': billRoutes,
    '/api/cash-sessions': cashSessionRoutes,
    '/api/cash-closures': cashClosureRoutes,
    '/api/reports': reportRoutes,
  });
  app.use('/api/orders', orderRoutes);
  const { baseUrl, server } = await startServer(app);
  const cashier = authHeader(CASHIER_ID, 'cashier', CASHIER_SESSION);
  const owner = authHeader(OWNER_ID, 'owner', 'owner-report-session');

  const authorize = async (orderId?: number) => {
    const response = await api(baseUrl, '/api/owner-pin/authorize', {
      method: 'POST',
      headers: cashier,
      body: {
        pin: '1234',
        operation: 'order.cancel',
        ...(orderId !== undefined ? { orderId: String(orderId) } : {}),
      },
    });
    assertEqualOrThrow(
      response.status,
      200,
      `Owner PIN authorizes cancellation${orderId === undefined ? '' : ` of order ${orderId}`}`,
    );
    return response.data.authorization as string;
  };
  const preview = (orderId: number, authorization: string, headers = cashier) =>
    api(baseUrl, `/api/orders/${orderId}/cancel/preview`, {
      method: 'POST',
      headers,
      body: { authorization },
    });
  const lookupInvoice = (authorization: string, sequenceNumber: string) =>
    api(baseUrl, '/api/owner-pin/lookup-invoice', {
      method: 'POST',
      headers: cashier,
      body: { authorization, sequenceNumber, operation: 'order.cancel' },
    });
  const cancel = (
    orderId: number,
    authorization: string,
    previewResult: any,
    key: string,
    headers = cashier,
    extra: Record<string, unknown> = {},
  ) =>
    api(baseUrl, `/api/orders/${orderId}/cancel`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': key },
      body: {
        authorization,
        financial_confirmation: {
          confirmed: true,
          refundAmountMinor: previewResult.refundAmountMinor,
          previewFingerprint: previewResult.previewFingerprint,
        },
        ...extra,
      },
    });

  try {
    const noAuth = await api(baseUrl, `/api/orders/${unpaid.orderId}/cancel/preview`, {
      method: 'POST',
      headers: cashier,
      body: {},
    });
    assertEqualOrThrow(noAuth.status, 400, 'preview rejects missing Owner authorization');

    const wrongOrderGrant = await api(baseUrl, '/api/owner-pin/authorize', {
      method: 'POST',
      headers: cashier,
      body: {
        pin: '1234',
        operation: 'order.cancel',
        orderId: String(unpaid.orderId + 999),
      },
    });
    const wrongOrderPreview = await preview(unpaid.orderId, wrongOrderGrant.data.authorization);
    assertEqualOrThrow(wrongOrderPreview.status, 403, 'grant bound to another order is rejected');

    const unpaidAuthorization = await authorize(unpaid.orderId);
    const unpaidPreview = await preview(unpaid.orderId, unpaidAuthorization);
    assertEqualOrThrow(unpaidPreview.status, 200, 'unpaid cancellation preview succeeds');
    assertEqualOrThrow(
      unpaidPreview.data.refundAmountMinor,
      0,
      'unpaid order preview has no refund',
    );
    db.prepare(
      `INSERT INTO role_permission_overrides (role, permission_id, effect, updated_by)
       VALUES ('cashier', 'orders.cancel.owner-approved', 'deny', ?)`,
    ).run(OWNER_ID);
    const deniedPreview = await preview(unpaid.orderId, unpaidAuthorization);
    assertEqualOrThrow(deniedPreview.status, 403, 'explicit denial blocks approved preview');
    assertEqualOrThrow(
      deniedPreview.data.code,
      'permission_denied',
      'permission denial is not PIN expiry',
    );
    const deniedCommit = await cancel(
      unpaid.orderId,
      unpaidAuthorization,
      unpaidPreview.data,
      'denied',
    );
    assertEqualOrThrow(deniedCommit.status, 403, 'permission revoked after preview blocks commit');
    db.prepare(
      "DELETE FROM role_permission_overrides WHERE role = 'cashier' AND permission_id = 'orders.cancel.owner-approved'",
    ).run();
    const unpaidCancel = await cancel(
      unpaid.orderId,
      unpaidAuthorization,
      unpaidPreview.data,
      'cancel-unpaid-1',
    );
    assertEqualOrThrow(unpaidCancel.status, 200, 'unpaid order cancellation succeeds');
    assertEqualOrThrow(
      unpaidCancel.data.order.id,
      unpaid.orderId,
      'original order ID is preserved',
    );
    assertEqualOrThrow(
      unpaidCancel.data.invoiceNumber,
      unpaid.invoiceNumber,
      'invoice number is preserved',
    );
    assertEqualOrThrow(
      unpaidCancel.data.bill.payment_status,
      'cancelled',
      'unpaid bill is marked cancelled',
    );
    assertEqualOrThrow(
      Number(
        (
          db
            .prepare('SELECT stock_quantity FROM products WHERE id = ?')
            .get('cancel-product') as any
        ).stock_quantity,
      ),
      96,
      'pending item stock is restored exactly once',
    );
    assertEqualOrThrow(
      Number(
        (
          db
            .prepare('SELECT COUNT(*) AS count FROM refunds WHERE bill_id = ?')
            .get(unpaid.billId) as any
        ).count,
      ),
      0,
      'unpaid cancellation creates no refund',
    );

    const replay = await cancel(
      unpaid.orderId,
      unpaidAuthorization,
      unpaidPreview.data,
      'cancel-unpaid-1',
    );
    assertEqualOrThrow(
      replay.status,
      200,
      'same idempotency key replays the original cancellation',
    );
    const duplicate = await cancel(
      unpaid.orderId,
      unpaidAuthorization,
      unpaidPreview.data,
      'cancel-unpaid-2',
    );
    assertEqualOrThrow(
      duplicate.status,
      403,
      'a consumed grant cannot authorize a second cancellation request',
    );
    assertEqualOrThrow(
      Number(
        (
          db
            .prepare('SELECT stock_quantity FROM products WHERE id = ?')
            .get('cancel-product') as any
        ).stock_quantity,
      ),
      96,
      'replay and duplicate do not restore stock again',
    );

    const paidAuthorization = await authorize(paid.orderId);
    const paidPreview = await preview(paid.orderId, paidAuthorization);
    assertEqualOrThrow(paidPreview.status, 200, 'paid cash cancellation preview succeeds');
    assertEqualOrThrow(
      paidPreview.data.refundAmountMinor,
      20000,
      'preview reports full refundable amount',
    );
    const paidCancel = await cancel(
      paid.orderId,
      paidAuthorization,
      paidPreview.data,
      'cancel-paid-1',
    );
    assertEqualOrThrow(paidCancel.status, 200, 'paid cash cancellation succeeds');
    assertEqualOrThrow(
      paidCancel.data.order.id,
      paid.orderId,
      'paid cancellation preserves the order ID',
    );
    assertEqualOrThrow(paidCancel.data.order.status, 'cancelled', 'paid order is marked cancelled');
    assertEqualOrThrow(
      paidCancel.data.bill.payment_status,
      'refunded',
      'paid bill is marked refunded',
    );
    assertEqualOrThrow(
      paidCancel.data.refund.amount_cents,
      20000,
      'full amount is recorded in minor units',
    );
    assertEqualOrThrow(paidCancel.data.refund.method, 'cash', 'refund uses cash');
    assertEqualOrThrow(
      paidCancel.data.refund.approved_by,
      OWNER_ID,
      'refund records approving Owner',
    );
    assertEqualOrThrow(
      paidCancel.data.refund.created_by,
      CASHIER_ID,
      'refund records initiating cashier',
    );
    assertEqualOrThrow(
      paidCancel.data.refund.cash_session_id,
      cashSessionId,
      'refund belongs to the active cash session',
    );
    assertEqualOrThrow(
      paidCancel.data.refund.shift_id,
      String(cashSessionId),
      'refund records the cash shift',
    );
    assertEqualOrThrow(
      paidCancel.data.bill.bill_number,
      paid.invoiceNumber,
      'paid invoice number is preserved',
    );
    assertEqualOrThrow(
      paidCancel.data.bill.payment_details,
      paid.paymentDetails,
      'historical payment detail is preserved',
    );
    assertEqualOrThrow(
      Number(
        (
          db
            .prepare('SELECT stock_quantity FROM products WHERE id = ?')
            .get('cancel-product') as any
        ).stock_quantity,
      ),
      97,
      'only the pending item is restored; started-item stock remains consumed',
    );
    assertEqualOrThrow(
      Number(
        (
          db
            .prepare('SELECT SUM(amount_cents) AS total FROM refunds WHERE cash_session_id = ?')
            .get(cashSessionId) as any
        ).total,
      ),
      20000,
      'cash session refund totals include the full cash refund once',
    );
    const audit = db
      .prepare(
        `
      SELECT actor_user_id, details_json FROM order_audit_log
      WHERE order_id = ? AND action = 'status_changed'
      ORDER BY id DESC LIMIT 1
    `,
      )
      .get(paid.orderId) as any;
    const auditDetails = JSON.parse(audit.details_json);
    assertEqualOrThrow(
      audit.actor_user_id,
      CASHIER_ID,
      'cancellation audit attributes the cashier',
    );
    assertEqualOrThrow(
      auditDetails.authorizing_owner_id,
      OWNER_ID,
      'cancellation audit attributes the Owner',
    );
    assertEqualOrThrow(
      auditDetails.refund_amount_minor,
      20000,
      'audit records the authoritative refund amount',
    );

    const financialSummary = await api(
      baseUrl,
      `/api/reports/financial-summary?start_date=${getCurrentInvoiceSequenceContext(db).todayDate}&end_date=${getCurrentInvoiceSequenceContext(db).todayDate}`,
      { headers: owner },
    );
    assertEqualOrThrow(
      financialSummary.status,
      200,
      'financial summary remains available after cancellation',
    );
    assertEqualOrThrow(
      Number(financialSummary.data.financialSummary.netCollected),
      0,
      'cancelled paid sale and its refund net to zero rather than counting the refund twice',
    );

    const splitOrder = seedOrder(db, 'SPLIT', { split: true });
    const splitPreview = await preview(splitOrder.orderId, await authorize(splitOrder.orderId));
    assertEqualOrThrow(splitPreview.status, 409, 'split-check cancellation is rejected');

    const partialOrder = seedOrder(db, 'PARTIAL', { paid: true });
    db.prepare(
      `
      UPDATE bills SET payment_status = 'partial', paid_amount = 50, balance = 50,
        payment_details = ? WHERE id = ?
    `,
    ).run(JSON.stringify([{ method: 'cash', amount: 50 }]), partialOrder.billId);
    const partialPreview = await preview(
      partialOrder.orderId,
      await authorize(partialOrder.orderId),
    );
    assertEqualOrThrow(partialPreview.status, 409, 'partial-payment cancellation is rejected');

    const previouslyRefunded = seedOrder(db, 'PREVIOUS-REFUND', { paid: true });
    db.prepare(
      `
      UPDATE bills SET payment_status = 'partially_refunded' WHERE id = ?
    `,
    ).run(previouslyRefunded.billId);
    db.prepare(
      `
      INSERT INTO refunds (
        bill_id, order_item_id, amount_cents, method, reason, shift_id,
        approved_by, created_by, created_at, cash_session_id
      ) VALUES (?, NULL, 100, 'cash', 'Prior refund', ?, ?, ?, ?, ?)
    `,
    ).run(
      previouslyRefunded.billId,
      String(cashSessionId),
      OWNER_ID,
      CASHIER_ID,
      now(),
      cashSessionId,
    );
    const refundedPreview = await preview(
      previouslyRefunded.orderId,
      await authorize(previouslyRefunded.orderId),
    );
    assertEqualOrThrow(refundedPreview.status, 409, 'previously refunded paid invoice is rejected');

    const correctedOrder = seedOrder(db, 'CORRECTED', { paid: true });
    recordOrderAudit(db, {
      orderId: correctedOrder.orderId,
      actorUserId: CASHIER_ID,
      action: 'paid_order_edit_adjusted',
      details: { test_correction_marker: true },
    });
    const correctedPreview = await preview(
      correctedOrder.orderId,
      await authorize(correctedOrder.orderId),
    );
    assertEqualOrThrow(correctedPreview.status, 409, 'corrected paid invoice is rejected');

    const staleAuthorization = await authorize(rollbackPaid.orderId);
    const stalePreview = await preview(rollbackPaid.orderId, staleAuthorization);
    db.prepare('UPDATE bills SET total = total + 1, updated_at = ? WHERE id = ?').run(
      now(),
      rollbackPaid.billId,
    );
    const staleCancel = await cancel(
      rollbackPaid.orderId,
      staleAuthorization,
      stalePreview.data,
      'cancel-stale-order',
    );
    assertEqualOrThrow(staleCancel.status, 409, 'changed invoice data invalidates the preview');
    assertEqualOrThrow(
      db.prepare('SELECT status FROM orders WHERE id = ?').get(rollbackPaid.orderId).status,
      'preparing',
      'stale confirmation does not cancel the order',
    );

    db.prepare('UPDATE bills SET total = ?, updated_at = ? WHERE id = ?').run(
      rollbackPaid.total,
      now(),
      rollbackPaid.billId,
    );
    const rollbackAuthorization = await authorize(rollbackPaid.orderId);
    const rollbackPreview = await preview(rollbackPaid.orderId, rollbackAuthorization);
    db.exec(`
      CREATE TRIGGER reject_cancel_order_update
      BEFORE UPDATE ON orders
      WHEN OLD.id = ${rollbackPaid.orderId}
      BEGIN SELECT RAISE(ABORT, 'forced cancellation rollback'); END;
    `);
    const beforeRollbackStock = Number(
      (db.prepare('SELECT stock_quantity FROM products WHERE id = ?').get('cancel-product') as any)
        .stock_quantity,
    );
    const rollback = await cancel(
      rollbackPaid.orderId,
      rollbackAuthorization,
      rollbackPreview.data,
      'cancel-rollback',
    );
    assertEqualOrThrow(rollback.status, 500, 'database failure aborts cancellation');
    assertEqualOrThrow(rollback.data.code, 'transaction_failed', 'transaction failure identified');
    assertEqualOrThrow(
      Number(
        (
          db
            .prepare('SELECT stock_quantity FROM products WHERE id = ?')
            .get('cancel-product') as any
        ).stock_quantity,
      ),
      beforeRollbackStock,
      'transaction rollback restores the original inventory value',
    );
    assertEqualOrThrow(
      Number(
        (
          db
            .prepare('SELECT COUNT(*) AS count FROM refunds WHERE bill_id = ?')
            .get(rollbackPaid.billId) as any
        ).count,
      ),
      0,
      'transaction rollback removes the attempted refund',
    );
    assertEqualOrThrow(
      db.prepare('SELECT payment_status FROM bills WHERE id = ?').get(rollbackPaid.billId)
        .payment_status,
      'paid',
      'transaction rollback preserves the paid bill state',
    );
    assertEqualOrThrow(
      db.prepare('SELECT status FROM order_items WHERE id = ?').get(rollbackPaid.itemIds[0]).status,
      'pending',
      'transaction rollback preserves pending item state',
    );
    db.exec('DROP TRIGGER reject_cancel_order_update');

    const rollbackRetry = await cancel(
      rollbackPaid.orderId,
      rollbackAuthorization,
      rollbackPreview.data,
      'cancel-rollback-retry',
    );
    assertEqualOrThrow(
      rollbackRetry.status,
      200,
      'a rolled-back cancellation retains the grant for one successful retry',
    );
    const rollbackSecondUse = await cancel(
      rollbackPaid.orderId,
      rollbackAuthorization,
      rollbackPreview.data,
      'cancel-rollback-second-use',
    );
    assertEqualOrThrow(
      rollbackSecondUse.status,
      403,
      'a successfully committed cancellation consumes the grant',
    );

    const flowPaid = seedOrder(db, 'FLOW-LOOKUP', { paid: true });
    db.prepare("UPDATE orders SET status = 'completed' WHERE id = ?").run(flowPaid.orderId);
    db.prepare("UPDATE order_items SET status = 'completed' WHERE order_id = ?").run(
      flowPaid.orderId,
    );
    const flowInvoice = constructInvoiceNumber(99, db).completeInvoiceNumber;
    db.prepare('UPDATE bills SET bill_number = ? WHERE id = ?').run(flowInvoice, flowPaid.billId);
    const flowAuthorization = await authorize();
    const flowLookup = await lookupInvoice(flowAuthorization, '99');
    assertEqualOrThrow(
      flowLookup.status,
      200,
      'end-to-end flow retrieves the invoice after PIN entry',
    );
    assertEqualOrThrow(
      String(flowLookup.data.order.id),
      String(flowPaid.orderId),
      'invoice lookup binds the grant to the selected order',
    );
    const flowPreview = await preview(flowPaid.orderId, flowAuthorization);
    assertEqualOrThrow(flowPreview.status, 200, 'the same grant can request cancellation preview');

    const realDateNow = Date.now;
    Date.now = () => realDateNow() + 10 * 60 * 1000;
    const expiredFlowPreview = await preview(flowPaid.orderId, flowAuthorization);
    Date.now = realDateNow;
    assertEqualOrThrow(expiredFlowPreview.status, 403, 'expired preview authorization is rejected');
    assertEqualOrThrow(
      expiredFlowPreview.data.code,
      'owner_authorization_invalid',
      'expired preview returns an authorization-specific error',
    );

    const renewedFlowAuthorization = await authorize(flowPaid.orderId);
    const renewedFlowPreview = await preview(flowPaid.orderId, renewedFlowAuthorization);
    assertEqualOrThrow(renewedFlowPreview.status, 200, 'renewed authorization resumes preview');
    const flowCancel = await cancel(
      flowPaid.orderId,
      renewedFlowAuthorization,
      renewedFlowPreview.data,
      'cancel-flow-lookup-preview-confirm',
    );
    assertEqualOrThrow(
      flowCancel.status,
      200,
      'end-to-end lookup, preview, confirmation, cancellation succeeds',
    );

    db.prepare("UPDATE cash_sessions SET status = 'closed', closed_at = ? WHERE id = ?").run(
      now(),
      cashSessionId,
    );
    db.prepare(
      "INSERT OR REPLACE INTO settings(key,value) VALUES('require_open_shift','true')",
    ).run();
    const closedSessionAuthorization = await authorize(closedShiftPaid.orderId);
    const closedSessionPreview = await preview(closedShiftPaid.orderId, closedSessionAuthorization);
    assertEqualOrThrow(
      closedSessionPreview.status,
      409,
      'cash refund preview rejects a closed cash shift',
    );
    assertOrThrow(
      closedSessionPreview.data.code === 'cash_session_required',
      'closed cash shift returns the active-session requirement code',
    );

    db.prepare("UPDATE settings SET value='false' WHERE key='require_open_shift'").run();
    const invalidPin = await api(baseUrl, '/api/owner-pin/authorize', {
      method: 'POST',
      headers: cashier,
      body: { pin: '9841', operation: 'order.cancel' },
    });
    assertEqualOrThrow(invalidPin.status, 403, 'wrong PIN denied');
    const { validateOwnerPinAuthorization } = require('../main/services/owner-pin-authorization');
    const context = {
      userId: CASHIER_ID,
      sessionId: CASHIER_SESSION,
      operation: 'order.cancel',
      orderId: String(closedShiftPaid.orderId),
    };
    assertOrThrow(
      validateOwnerPinAuthorization(closedSessionAuthorization, { ...context, tenant: db }),
      'current tenant accepted',
    );
    assertEqualOrThrow(
      validateOwnerPinAuthorization(closedSessionAuthorization, { ...context, tenant: {} }),
      null,
      'other tenant rejected',
    );
    seedCustomer(db, 'buyer', 'Wallet Buyer', '+10000000099');
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('loyalty_enabled','true')").run();
    const { paymentMethodBreakdown } = require('../main/services/payment-method-breakdown');
    const methodNet = (method: string) =>
      paymentMethodBreakdown(db, {
        startDate: getCurrentInvoiceSequenceContext(db).todayDate,
      }).find((entry: { method: string }) => entry.method === method)?.total ?? 0;
    for (const [name, lines] of Object.entries({
      cash: [{ method: 'cash', amount: 100 }],
      wallet: [{ method: 'wallet', amount: 100 }],
      card: [{ method: 'card', amount: 100 }],
      custom: [{ method: 'InstaPay', payment_method_id: 5, amount: 100 }],
      adjusted: [
        { method: 'cash', amount: 70 },
        { method: 'cash', amount: 30, paid_order_adjustment: true },
      ],
      repeated: [
        { method: 'cash', amount: 20 },
        { method: 'cash', amount: 80 },
      ],
      mixed: [
        { method: 'cash', amount: 30 },
        { method: 'card', amount: 70 },
      ],
    })) {
      const before = new Map(lines.map((line) => [line.method, methodNet(line.method)]));
      const sale = seedOrder(db, 'METHOD-' + name, { paid: true });
      db.prepare('UPDATE bills SET payment_details=? WHERE id=?').run(
        JSON.stringify(lines),
        sale.billId,
      );
      if (name === 'adjusted')
        recordOrderAudit(db, {
          orderId: sale.orderId,
          actorUserId: CASHIER_ID,
          action: 'paid_order_edit_adjusted',
          details: { bill_id: sale.billId, adjustment_type: 'collect', amount_minor: 3000 },
        });
      if (name === 'wallet')
        db.prepare("UPDATE bills SET customer_id='buyer' WHERE id=?").run(sale.billId);
      const grant = await authorize(sale.orderId);
      const first = await preview(sale.orderId, grant);
      const second = await preview(sale.orderId, grant);
      assertEqualOrThrow(first.status, 200, name + ' preview');
      assertEqualOrThrow(
        first.data.previewFingerprint,
        second.data.previewFingerprint,
        name + ' repeat preview',
      );
      if (name === 'mixed') {
        db.exec(
          "CREATE TRIGGER fail_card_reversal BEFORE INSERT ON refunds WHEN NEW.method='card' BEGIN SELECT RAISE(ABORT,'forced reversal error'); END",
        );
        const failure = await cancel(sale.orderId, grant, first.data, 'fail-second-tender');
        assertEqualOrThrow(failure.data.code, 'reversal_failed', 'specific reversal failure');
        assertEqualOrThrow(
          db.prepare('SELECT COUNT(*) n FROM refunds WHERE bill_id=?').get(sale.billId).n,
          0,
          'first tender rolled back',
        );
        assertEqualOrThrow(
          db.prepare('SELECT payment_status FROM bills WHERE id=?').get(sale.billId).payment_status,
          'paid',
          'failed reversal retains paid state',
        );
        db.exec('DROP TRIGGER fail_card_reversal');
      }
      const results = await Promise.all(
        [1, 2].map((i) => cancel(sale.orderId, grant, first.data, 'race-' + name + i)),
      );
      assertEqualOrThrow(
        results.filter((r) => r.status === 200).length,
        1,
        name + ' one winner ' + results.map((r) => r.status + ':' + r.data.code),
      );
      if (name === 'wallet')
        assertEqualOrThrow(
          db
            .prepare("SELECT COUNT(*) n FROM loyalty_ledger WHERE bill_id=? AND type='credit'")
            .get(sale.billId).n,
          1,
          'one wallet credit',
        );
      for (const method of new Set(lines.map((l) => l.method))) {
        assertEqualOrThrow(
          methodNet(method),
          before.get(method),
          name + ' method total returns to baseline',
        );
        const amount = lines.filter((l) => l.method === method).reduce((a, l) => a + l.amount, 0);
        assertEqualOrThrow(
          db
            .prepare(
              'SELECT SUM(amount_cents) AS n FROM refunds WHERE bill_id=? AND method=? AND cash_session_id=0',
            )
            .get(sale.billId, method).n,
          amount * 100,
          name + ' reversal',
        );
      }
    }
    const reduced = seedOrder(db, 'reduced', { paid: true });
    db.prepare('UPDATE bills SET total=70 WHERE id=?').run(reduced.billId);
    db.prepare(
      "INSERT INTO refunds(bill_id,amount_cents,method,reason,approved_by,created_by,created_at,cash_session_id) VALUES(?,3000,'cash','Paid edit',?,?,?,0)",
    ).run(reduced.billId, OWNER_ID, CASHIER_ID, now());
    recordOrderAudit(db, {
      orderId: reduced.orderId,
      actorUserId: CASHIER_ID,
      action: 'paid_order_edit_adjusted',
      details: { bill_id: reduced.billId, adjustment_type: 'refund', amount_minor: 3000 },
    });
    const approval = await authorize(reduced.orderId);
    const remaining = await preview(reduced.orderId, approval);
    assertEqualOrThrow(remaining.data.refundAmountMinor, 7000, 'only remaining amount after edit');
    assertEqualOrThrow(
      (await cancel(reduced.orderId, approval, remaining.data, 'reduced')).status,
      200,
      'reduced paid sale cancels',
    );
    assertEqualOrThrow(
      db.prepare('SELECT SUM(amount_cents) n FROM refunds WHERE bill_id=?').get(reduced.billId).n,
      10000,
      'no double return after edit',
    );

    // Zero-total settled order (100% discount / Free/Comp) cancels cleanly without refund and restores pending stock.
    {
      const freeOrder = seedOrder(db, 'ZERO-SETTLED', { paid: false, itemStatuses: ['pending'] });
      db.prepare(
        "UPDATE orders SET subtotal = 0, total = 0, status = 'completed' WHERE id = ?",
      ).run(freeOrder.orderId);
      db.prepare(
        "UPDATE bills SET subtotal = 0, total = 0, paid_amount = 0, balance = 0, payment_status = 'paid', payment_details = '[]' WHERE id = ?",
      ).run(freeOrder.billId);
      const stockBeforeFree = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'cancel-product'").get() as any)
          .stock_quantity,
      );
      const freeGrant = await authorize(freeOrder.orderId);
      const freePreview = await preview(freeOrder.orderId, freeGrant);
      assertEqualOrThrow(freePreview.status, 200, 'zero-total settled order preview succeeds');
      assertEqualOrThrow(
        freePreview.data.refundAmountMinor,
        0,
        'zero-total settled preview requires zero refund',
      );
      assertEqualOrThrow(
        freePreview.data.reversals.length,
        0,
        'zero-total settled preview has no tender reversals',
      );

      const freeCommit = await cancel(
        freeOrder.orderId,
        freeGrant,
        freePreview.data,
        'cancel-zero-settled',
      );
      assertEqualOrThrow(freeCommit.status, 200, 'zero-total settled order cancellation succeeds');
      assertEqualOrThrow(
        (db.prepare('SELECT status FROM orders WHERE id = ?').get(freeOrder.orderId) as any).status,
        'cancelled',
        'zero-total settled order marked cancelled in DB',
      );
      assertEqualOrThrow(
        (
          db
            .prepare('SELECT payment_status, bill_number FROM bills WHERE id = ?')
            .get(freeOrder.billId) as any
        ).payment_status,
        'cancelled',
        'zero-total settled bill marked cancelled in DB',
      );
      assertEqualOrThrow(
        (db.prepare('SELECT bill_number FROM bills WHERE id = ?').get(freeOrder.billId) as any)
          .bill_number,
        freeOrder.invoiceNumber,
        'zero-total settled bill preserves invoice number',
      );
      assertEqualOrThrow(
        Number(
          (
            db
              .prepare("SELECT stock_quantity FROM products WHERE id = 'cancel-product'")
              .get() as any
          ).stock_quantity,
        ),
        stockBeforeFree + 1,
        'zero-total settled cancellation restores pending inventory',
      );
      assertEqualOrThrow(
        Number(
          (
            db
              .prepare('SELECT COUNT(*) n FROM refunds WHERE bill_id = ?')
              .get(freeOrder.billId) as any
          ).n,
        ),
        0,
        'zero-total settled cancellation creates no refund rows',
      );
    }

    // Wrong-operation and wrong-order Owner PIN grants are rejected without mutating DB.
    {
      const guarded = seedOrder(db, 'AUTHZ-GUARD', { paid: false, itemStatuses: ['pending'] });
      const stockBeforeGuard = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'cancel-product'").get() as any)
          .stock_quantity,
      );
      const editOpAuth = await api(baseUrl, '/api/owner-pin/authorize', {
        method: 'POST',
        headers: cashier,
        body: { pin: '1234', operation: 'order.edit', orderId: String(guarded.orderId) },
      });
      assertEqualOrThrow(
        editOpAuth.status,
        200,
        'order.edit grant issued for cross-operation check',
      );
      const wrongOpPreview = await preview(guarded.orderId, editOpAuth.data.authorization);
      assertEqualOrThrow(
        wrongOpPreview.status,
        403,
        'wrong-operation grant rejected on cancel preview',
      );
      assertEqualOrThrow(
        wrongOpPreview.data.code,
        'owner_authorization_invalid',
        'wrong-operation rejection returns owner_authorization_invalid',
      );

      const wrongOrderGrant = await authorize(guarded.orderId + 999);
      const wrongOrderCommit = await cancel(
        guarded.orderId,
        wrongOrderGrant,
        { previewFingerprint: 'dummy', refundAmountMinor: 0 },
        'wrong-order-cancel',
      );
      assertEqualOrThrow(
        wrongOrderCommit.status,
        403,
        'wrong-order grant rejected on cancel commit',
      );
      assertEqualOrThrow(
        (db.prepare('SELECT status FROM orders WHERE id = ?').get(guarded.orderId) as any).status,
        'pending',
        'unauthorized cancellation leaves order pending in DB',
      );
      assertEqualOrThrow(
        Number(
          (
            db
              .prepare("SELECT stock_quantity FROM products WHERE id = 'cancel-product'")
              .get() as any
          ).stock_quantity,
        ),
        stockBeforeGuard,
        'unauthorized cancellation leaves inventory unchanged',
      );
    }

    // Latest 3 recent orders (including bill-less unpaid, paid completed cash, and paid card)
    // can each be selected and removed individually, and removed orders do not affect
    // checkout, active orders, shift expected cash, or EOD cash reports.
    {
      // Open a fresh shift for clean EOD / session cash reconciliation.
      // Tag any earlier fixture payment_details lines missing cash_session_id with 0
      // so same-second legacy timestamp fallback cannot pull prior test fixtures into this shift.
      for (const row of db
        .prepare('SELECT id, payment_details FROM bills WHERE payment_details IS NOT NULL')
        .all() as Array<{ id: number; payment_details: string }>) {
        try {
          const parsed = JSON.parse(row.payment_details);
          if (Array.isArray(parsed) && parsed.some((p: any) => p && p.cash_session_id == null)) {
            const tagged = parsed.map((p: any) =>
              p && p.cash_session_id == null ? { ...p, cash_session_id: 0 } : p,
            );
            db.prepare('UPDATE bills SET payment_details = ? WHERE id = ?').run(
              JSON.stringify(tagged),
              row.id,
            );
          }
        } catch {
          // ignore non-JSON rows
        }
      }
      db.prepare(
        "UPDATE cash_sessions SET status = 'closed', closed_at = ? WHERE status = 'open'",
      ).run(now());
      const openShiftRes = await api(baseUrl, '/api/cash-sessions/open', {
        method: 'POST',
        headers: cashier,
        body: { opening_float_cents: 50000 },
      });
      assertEqualOrThrow(openShiftRes.status, 200, 'fresh shift opens for recent-3 removal test');
      const liveShiftId = Number(openShiftRes.data.id);

      const keptOrderRes = await api(baseUrl, '/api/orders', {
        method: 'POST',
        headers: cashier,
        body: { type: 'takeaway', items: [{ product_id: 'cancel-product', quantity: 1 }] },
      });
      assertEqualOrThrow(keptOrderRes.status, 201, 'kept baseline order created');
      const keptOrderId = Number(keptOrderRes.data.order.id);
      const keptBillRes = await api(baseUrl, '/api/bills/generate', {
        method: 'POST',
        headers: cashier,
        body: { order_id: keptOrderId },
      });
      assertEqualOrThrow(keptBillRes.status, 201, 'kept baseline bill created');
      const keptPayRes = await api(baseUrl, `/api/bills/${keptBillRes.data.bill.id}/payment`, {
        method: 'POST',
        headers: cashier,
        body: { method: 'cash', amount: 100 },
      });
      assertEqualOrThrow(keptPayRes.status, 200, 'kept baseline order paid cash');

      // Capture baseline reports right after the single kept 100 EGP cash order.
      const todayDate = getCurrentInvoiceSequenceContext(db).todayDate;
      const shiftBaseline = await api(baseUrl, '/api/cash-sessions/current', {
        headers: cashier,
      });
      assertOrThrow(
        !('expected_cash_cents' in (shiftBaseline.data || {})),
        'GET /cash-sessions/current omits expected_cash_cents before close (blind close)',
      );
      const shiftXBaseline = await api(
        baseUrl,
        `/api/reports/x-report?date=${todayDate}&session_id=${liveShiftId}`,
        { headers: owner },
      );
      assertEqualOrThrow(
        Number(shiftXBaseline.data.xReport.session.expected_cash_cents),
        60000,
        'shift expected cash equals 500 float + 100 kept cash order',
      );
      const xBaseline = await api(baseUrl, `/api/reports/x-report?date=${todayDate}`, {
        headers: owner,
      });
      assertEqualOrThrow(xBaseline.status, 200, 'baseline X-report loads');
      const baseExpectedCash = Number(xBaseline.data.xReport.expectedCashCents);
      const baseNetCollected = Number(xBaseline.data.xReport.netCollected);
      const summaryBaseline = await api(baseUrl, `/api/reports/summary?date=${todayDate}`, {
        headers: owner,
      });
      assertEqualOrThrow(summaryBaseline.status, 200, 'baseline summary loads');
      const baseSummaryCollected = Number(summaryBaseline.data.summary.bills.collected);
      const baseSummaryOrderCount = Number(summaryBaseline.data.summary.orders.count);

      // Create the 3 most recent orders:
      // Recent #3 (3rd newest): Paid card order (200 EGP)
      const r3Create = await api(baseUrl, '/api/orders', {
        method: 'POST',
        headers: cashier,
        body: { type: 'takeaway', items: [{ product_id: 'cancel-product', quantity: 2 }] },
      });
      assertEqualOrThrow(r3Create.status, 201, 'recent #3 order created');
      const r3Id = Number(r3Create.data.order.id);
      const r3Bill = await api(baseUrl, '/api/bills/generate', {
        method: 'POST',
        headers: cashier,
        body: { order_id: r3Id },
      });
      assertEqualOrThrow(r3Bill.status, 201, 'recent #3 bill created');
      const r3Pay = await api(baseUrl, `/api/bills/${r3Bill.data.bill.id}/payment`, {
        method: 'POST',
        headers: cashier,
        body: { method: 'card', amount: 200 },
      });
      assertEqualOrThrow(r3Pay.status, 200, 'recent #3 paid by card');

      // Recent #2 (2nd newest): Paid cash completed order (100 EGP)
      const r2Create = await api(baseUrl, '/api/orders', {
        method: 'POST',
        headers: cashier,
        body: { type: 'takeaway', items: [{ product_id: 'cancel-product', quantity: 1 }] },
      });
      assertEqualOrThrow(r2Create.status, 201, 'recent #2 order created');
      const r2Id = Number(r2Create.data.order.id);
      const r2Bill = await api(baseUrl, '/api/bills/generate', {
        method: 'POST',
        headers: cashier,
        body: { order_id: r2Id },
      });
      assertEqualOrThrow(r2Bill.status, 201, 'recent #2 bill created');
      const r2Pay = await api(baseUrl, `/api/bills/${r2Bill.data.bill.id}/payment`, {
        method: 'POST',
        headers: cashier,
        body: { method: 'cash', amount: 100 },
      });
      assertEqualOrThrow(r2Pay.status, 200, 'recent #2 paid by cash');
      db.prepare("UPDATE orders SET status = 'completed' WHERE id = ?").run(r2Id);

      // Recent #1 (newest): Unpaid order with NO bill generated yet (100 EGP, pending item)
      const r1Create = await api(baseUrl, '/api/orders', {
        method: 'POST',
        headers: cashier,
        body: { type: 'takeaway', items: [{ product_id: 'cancel-product', quantity: 1 }] },
      });
      assertEqualOrThrow(r1Create.status, 201, 'recent #1 bill-less unpaid order created');
      const r1Id = Number(r1Create.data.order.id);

      const keptInitialStatus = (
        db.prepare('SELECT status FROM orders WHERE id = ?').get(keptOrderId) as any
      ).status;
      const r3InitialStatus = (
        db.prepare('SELECT status FROM orders WHERE id = ?').get(r3Id) as any
      ).status;

      const stockAfterThreeCreated = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'cancel-product'").get() as any)
          .stock_quantity,
      );

      // Invalid Owner PIN is rejected without changing any of the 3 recent orders.
      const badPinRecent = await api(baseUrl, '/api/owner-pin/authorize', {
        method: 'POST',
        headers: cashier,
        body: { pin: '9999', operation: 'order.cancel' },
      });
      assertEqualOrThrow(
        badPinRecent.status,
        403,
        'invalid PIN rejected before recent-order removal',
      );

      // Recent-orders endpoint requires valid authorization and returns the 3 newest orders first.
      const unauthRecent = await api(baseUrl, '/api/owner-pin/recent-orders', {
        method: 'POST',
        headers: cashier,
        body: { authorization: 'invalid-token-value-that-fails', operation: 'order.cancel' },
      });
      assertEqualOrThrow(unauthRecent.status, 403, 'recent-orders rejects invalid authorization');

      const g1 = await authorize();
      const recentList1 = await api(baseUrl, '/api/owner-pin/recent-orders', {
        method: 'POST',
        headers: cashier,
        body: { authorization: g1, operation: 'order.cancel', limit: 5 },
      });
      assertEqualOrThrow(recentList1.status, 200, 'recent-orders returns 200 with valid Owner PIN');
      assertEqualOrThrow(
        JSON.stringify(recentList1.data.orders.slice(0, 3).map((e: any) => Number(e.order.id))),
        JSON.stringify([r1Id, r2Id, r3Id]),
        'recent-orders lists the 3 most recent orders in newest-first order',
      );

      // Remove recent #1 (newest, bill-less unpaid order)
      const sel1 = await api(baseUrl, '/api/owner-pin/select-order', {
        method: 'POST',
        headers: cashier,
        body: { authorization: g1, orderId: r1Id, operation: 'order.cancel' },
      });
      assertEqualOrThrow(sel1.status, 200, 'select-order binds grant to newest bill-less order');
      assertEqualOrThrow(sel1.data.invoiceNumber, null, 'bill-less order has null invoiceNumber');
      const prev1 = await preview(r1Id, g1);
      assertEqualOrThrow(prev1.status, 200, 'bill-less unpaid order preview succeeds');
      assertEqualOrThrow(prev1.data.refundAmountMinor, 0, 'bill-less order preview has 0 refund');
      const com1 = await cancel(r1Id, g1, prev1.data, 'cancel-recent-1');
      assertEqualOrThrow(com1.status, 200, 'newest bill-less order cancels cleanly');
      assertEqualOrThrow(
        (db.prepare('SELECT status FROM orders WHERE id = ?').get(r1Id) as any).status,
        'cancelled',
        'recent #1 persisted as cancelled',
      );
      assertEqualOrThrow(
        (db.prepare('SELECT status FROM orders WHERE id = ?').get(r2Id) as any).status,
        'completed',
        'removing recent #1 leaves recent #2 unchanged',
      );
      assertEqualOrThrow(
        (db.prepare('SELECT status FROM orders WHERE id = ?').get(r3Id) as any).status,
        r3InitialStatus,
        'removing recent #1 leaves recent #3 unchanged',
      );
      assertEqualOrThrow(
        Number(
          (
            db
              .prepare("SELECT stock_quantity FROM products WHERE id = 'cancel-product'")
              .get() as any
          ).stock_quantity,
        ),
        stockAfterThreeCreated + 1,
        'removing recent #1 restores its pending stock once',
      );

      // Remove recent #2 (2nd newest, paid completed cash order)
      const g2 = await authorize();
      const recentList2 = await api(baseUrl, '/api/owner-pin/recent-orders', {
        method: 'POST',
        headers: cashier,
        body: { authorization: g2, operation: 'order.cancel', limit: 5 },
      });
      assertEqualOrThrow(
        JSON.stringify(recentList2.data.orders.slice(0, 2).map((e: any) => Number(e.order.id))),
        JSON.stringify([r2Id, r3Id]),
        'after removing recent #1, recent #2 and #3 remain at top of recent-orders',
      );
      const sel2 = await api(baseUrl, '/api/owner-pin/select-order', {
        method: 'POST',
        headers: cashier,
        body: { authorization: g2, orderId: r2Id, operation: 'order.cancel' },
      });
      assertEqualOrThrow(sel2.status, 200, 'select-order binds grant to recent #2');
      const prev2 = await preview(r2Id, g2);
      assertEqualOrThrow(prev2.status, 200, 'recent #2 cash refund preview succeeds');
      assertEqualOrThrow(prev2.data.refundAmountMinor, 10000, 'recent #2 previews 100 EGP refund');
      const com2 = await cancel(r2Id, g2, prev2.data, 'cancel-recent-2');
      assertEqualOrThrow(com2.status, 200, 'recent #2 paid cash order cancels cleanly');
      assertEqualOrThrow(
        (db.prepare('SELECT status FROM orders WHERE id = ?').get(r2Id) as any).status,
        'cancelled',
        'recent #2 persisted as cancelled',
      );
      assertEqualOrThrow(
        (
          db
            .prepare('SELECT payment_status FROM bills WHERE id = ?')
            .get(r2Bill.data.bill.id) as any
        ).payment_status,
        'refunded',
        'recent #2 bill marked refunded',
      );
      assertEqualOrThrow(
        (db.prepare('SELECT status FROM orders WHERE id = ?').get(r3Id) as any).status,
        r3InitialStatus,
        'removing recent #2 leaves recent #3 unchanged',
      );

      // Remove recent #3 (3rd newest, paid card order)
      const g3 = await authorize();
      const sel3 = await api(baseUrl, '/api/owner-pin/select-order', {
        method: 'POST',
        headers: cashier,
        body: { authorization: g3, orderId: r3Id, operation: 'order.cancel' },
      });
      assertEqualOrThrow(sel3.status, 200, 'select-order binds grant to recent #3');
      const prev3 = await preview(r3Id, g3);
      assertEqualOrThrow(prev3.status, 200, 'recent #3 card refund preview succeeds');
      assertEqualOrThrow(prev3.data.refundAmountMinor, 20000, 'recent #3 previews 200 EGP refund');
      const com3 = await cancel(r3Id, g3, prev3.data, 'cancel-recent-3');
      assertEqualOrThrow(com3.status, 200, 'recent #3 paid card order cancels cleanly');
      assertEqualOrThrow(
        (db.prepare('SELECT status FROM orders WHERE id = ?').get(r3Id) as any).status,
        'cancelled',
        'recent #3 persisted as cancelled',
      );
      assertEqualOrThrow(
        (
          db
            .prepare('SELECT payment_status FROM bills WHERE id = ?')
            .get(r3Bill.data.bill.id) as any
        ).payment_status,
        'refunded',
        'recent #3 bill marked refunded',
      );
      assertEqualOrThrow(
        (db.prepare('SELECT status FROM orders WHERE id = ?').get(keptOrderId) as any).status,
        keptInitialStatus,
        'kept baseline order remains untouched after removing the 3 newest orders',
      );

      // Active orders exclude all 3 removed orders.
      const activeOrdersRes = await api(baseUrl, '/api/orders?view=active', {
        headers: cashier,
      });
      assertEqualOrThrow(activeOrdersRes.status, 200, 'active orders endpoint succeeds');
      const activeIds = new Set(activeOrdersRes.data.orders.map((o: any) => Number(o.id)));
      assertOrThrow(!activeIds.has(r1Id), 'recent #1 absent from active orders');
      assertOrThrow(!activeIds.has(r2Id), 'recent #2 absent from active orders');
      assertOrThrow(!activeIds.has(r3Id), 'recent #3 absent from active orders');

      // Cancelled unpaid bill cannot be paid at checkout.
      const payCancelledBill = await api(baseUrl, `/api/bills/${unpaid.billId}/payment`, {
        method: 'POST',
        headers: cashier,
        body: { method: 'cash', amount: unpaid.total },
      });
      assertEqualOrThrow(payCancelledBill.status, 409, 'paying a cancelled order bill is rejected');
      assertOrThrow(
        /cancelled/i.test(String(payCancelledBill.data.error || '')),
        'paying a cancelled bill returns a clear cancelled-bill error message',
      );

      // Verify shift expected cash, X-report, summary, and shift/day EOD close return to baseline.
      const shiftAfter = await api(baseUrl, '/api/cash-sessions/current', {
        headers: cashier,
      });
      assertOrThrow(
        !('expected_cash_cents' in (shiftAfter.data || {})),
        'GET /cash-sessions/current omits expected_cash_cents after cancellations (blind close)',
      );
      const shiftXAfter = await api(
        baseUrl,
        `/api/reports/x-report?date=${todayDate}&session_id=${liveShiftId}`,
        { headers: owner },
      );
      assertEqualOrThrow(
        Number(shiftXAfter.data.xReport.session.expected_cash_cents),
        60000,
        'shift expected cash excludes all 3 removed orders (500 float + 100 kept)',
      );
      const xAfter = await api(baseUrl, `/api/reports/x-report?date=${todayDate}`, {
        headers: owner,
      });
      assertEqualOrThrow(
        Number(xAfter.data.xReport.expectedCashCents),
        baseExpectedCash,
        'X-report expected cash returns to exact baseline after removing latest 3 orders',
      );
      assertEqualOrThrow(
        Number(xAfter.data.xReport.netCollected),
        baseNetCollected,
        'X-report netCollected returns to exact baseline after removing latest 3 orders',
      );
      const summaryAfter = await api(baseUrl, `/api/reports/summary?date=${todayDate}`, {
        headers: owner,
      });
      assertEqualOrThrow(
        Number(summaryAfter.data.summary.bills.collected),
        baseSummaryCollected,
        'summary collected total excludes all 3 removed orders',
      );
      assertEqualOrThrow(
        Number(summaryAfter.data.summary.orders.count),
        baseSummaryOrderCount,
        'summary order count excludes all 3 removed orders',
      );

      // Close the shift and verify immutable shift closure reflects only the kept 100 EGP cash order.
      const shiftCloseRes = await api(baseUrl, `/api/cash-sessions/${liveShiftId}/close`, {
        method: 'POST',
        headers: cashier,
        body: { counted_cash_cents: 60000 },
      });
      assertEqualOrThrow(shiftCloseRes.status, 200, 'shift closes cleanly');
      assertEqualOrThrow(
        Number(shiftCloseRes.data.expected_cash_cents),
        60000,
        'shift close expected cash excludes removed orders',
      );
      assertEqualOrThrow(
        Number(shiftCloseRes.data.variance_cents),
        0,
        'shift close variance is 0 when counting float + kept cash order',
      );
      const closureRow = db
        .prepare('SELECT net_collected_cents, refunded_cents FROM cash_closures WHERE id = ?')
        .get(shiftCloseRes.data.closure_id) as {
        net_collected_cents: number;
        refunded_cents: number;
      };
      assertEqualOrThrow(
        Number(closureRow.net_collected_cents),
        10000,
        'shift closure net_collected_cents equals only the 100 EGP kept order',
      );
      assertEqualOrThrow(
        Number(closureRow.refunded_cents),
        30000,
        'shift closure preserves audit trail of 300 EGP refunded across removed paid orders',
      );
    }
    console.log('Secure order cancellation tests passed');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
