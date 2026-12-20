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

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const {
  initTestDb,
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
const { getCurrentInvoiceSequenceContext, recordOrderAudit } = require('../main/db');
const { ownerPinRoutes } = require('../main/routes/owner-pin');
const { orderCancellationRoutes } = require('../main/routes/order-cancellation');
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
    '/api/reports': reportRoutes,
  });
  const { baseUrl, server } = await startServer(app);
  const cashier = authHeader(CASHIER_ID, 'cashier', CASHIER_SESSION);
  const owner = authHeader(OWNER_ID, 'owner', 'owner-report-session');

  const authorize = async (orderId: number) => {
    const response = await api(baseUrl, '/api/owner-pin/authorize', {
      method: 'POST',
      headers: cashier,
      body: {
        pin: '1234',
        operation: 'order.cancel',
        orderId: String(orderId),
      },
    });
    assertEqualOrThrow(
      response.status,
      200,
      `Owner PIN authorizes cancellation of order ${orderId}`,
    );
    return response.data.authorization as string;
  };
  const preview = (orderId: number, authorization: string, headers = cashier) =>
    api(baseUrl, `/api/orders/${orderId}/cancel/preview`, {
      method: 'POST',
      headers,
      body: { authorization },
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
      409,
      'new cancellation request rejects an already-cancelled order',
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

    db.prepare("UPDATE cash_sessions SET status = 'closed', closed_at = ? WHERE id = ?").run(
      now(),
      cashSessionId,
    );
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
