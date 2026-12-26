/**
 * Secure whole-order editing with isolated database coverage.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/secure-order-edit.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-secure-order-edit-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

process.env.JWT_SECRET = 'test-secret-secure-order-edit';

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
const { orderRoutes } = require('../main/routes/orders');
const { billRoutes } = require('../main/routes/bills');
const { ownerPinRoutes } = require('../main/routes/owner-pin');
const { printerRoutes } = require('../main/routes/printers');
const { createOwnerPinAuthorization } = require('../main/services/owner-pin-authorization');
const { paymentMethodBreakdown } = require('../main/services/payment-method-breakdown');

function authHeader(id: string, role: string, jti: string) {
  return {
    Authorization: `Bearer ${jwt.sign(
      { userId: id, email: `${id}@test.local`, role, jti },
      getJWTSecret(),
      { expiresIn: '1h' },
    )}`,
  };
}

async function main() {
  console.log('Secure backend order editing');
  console.log('='.repeat(60));
  resetCounters();
  const db = initTestDb();

  db.prepare(`
    INSERT INTO users (id, name, email, password, role, pin_hash, is_active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
  `).run(
    'cashier-edit',
    'Cashier Edit',
    'cashier-edit@test.local',
    bcrypt.hashSync('testpass123', 10),
    'cashier',
    null,
    now(),
    now(),
  );
  db.prepare(`
    INSERT INTO users (id, name, email, password, role, pin_hash, is_active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
  `).run(
    'owner-edit',
    'Owner Edit',
    'owner-edit@test.local',
    bcrypt.hashSync('testpass123', 10),
    'owner',
    bcrypt.hashSync('1234', 10),
    now(),
    now(),
  );
  db.prepare(`INSERT INTO categories (id, name, sort_order) VALUES ('cat-edit', 'Edit', 1)`).run();
  db.prepare(`
    INSERT INTO products (id, category_id, name, price, tax_type, is_active, sort_order, track_inventory, stock_quantity, created_at, updated_at)
    VALUES ('prod-a', 'cat-edit', 'Product A', 100, 'none', 1, 1, 1, 50, ?, ?)
  `).run(now(), now());
  db.prepare(`
    INSERT INTO products (id, category_id, name, price, tax_type, is_active, sort_order, track_inventory, stock_quantity, created_at, updated_at)
    VALUES ('prod-b', 'cat-edit', 'Product B', 50, 'none', 1, 2, 1, 50, ?, ?)
  `).run(now(), now());

  db.prepare(`
    INSERT INTO orders (order_number, type, status, subtotal, tax_amount, total, created_at, updated_at)
    VALUES ('ORD-SECURE-1', 'takeaway', 'pending', 200, 0, 200, ?, ?)
  `).run(now(), now());
  const orderId = (
    db.prepare(`SELECT id FROM orders WHERE order_number = 'ORD-SECURE-1'`).get() as any
  ).id;
  db.prepare(`
    INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, subtotal, tax_amount, total, status, inventory_deducted_quantity, inventory_product_id, created_at, updated_at)
    VALUES (?, 'prod-a', 'Product A', 100, 2, 200, 0, 200, 'pending', 2, 'prod-a', ?, ?)
  `).run(orderId, now(), now());
  const itemId = (db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(orderId) as any)
    .id;
  db.prepare(`
    UPDATE products SET stock_quantity = stock_quantity - 2 WHERE id = 'prod-a'
  `).run();
  db.prepare(`
    INSERT INTO bills (bill_number, order_id, subtotal, total, paid_amount, balance, payment_status, created_at, updated_at)
    VALUES ('INV-SECURE-1', ?, 200, 200, 0, 200, 'unpaid', ?, ?)
  `).run(orderId, now(), now());

  const app = createApp({
    '/api/orders': orderRoutes,
    '/api/bills': billRoutes,
    '/api/owner-pin': ownerPinRoutes,
    '/api/printers': printerRoutes,
  });
  const { baseUrl, server } = await startServer(app);
  const cashier = authHeader('cashier-edit', 'cashier', 'cashier-session-edit');
  const grant = (targetOrderId = orderId) =>
    createOwnerPinAuthorization(
      {
        userId: 'cashier-edit',
        sessionId: 'cashier-session-edit',
        operation: 'order.edit',
        orderId: String(targetOrderId),
      },
      'owner-edit',
    ).token;

  const edit = (authorization: string, items: any[], key: string, extra: any = {}) =>
    api(baseUrl, `/api/orders/${orderId}/edit`, {
      method: 'PATCH',
      headers: { ...cashier, 'Idempotency-Key': key },
      body: { authorization, items, ...extra },
    });
  const seedDifferentialOrder = (suffix: string, status: string, quantity: number) => {
    db.prepare(`
      INSERT INTO orders (order_number, type, status, subtotal, tax_amount, total, created_at, updated_at)
      VALUES (?, 'takeaway', 'pending', ?, 0, ?, ?, ?)
    `).run(`ORD-DIFF-${suffix}`, quantity * 100, quantity * 100, now(), now());
    const target = db
      .prepare('SELECT id FROM orders WHERE order_number = ?')
      .get(`ORD-DIFF-${suffix}`) as any;
    db.prepare(`
      INSERT INTO order_items (
        order_id, product_id, product_name, unit_price, quantity,
        subtotal, tax_amount, total, status, inventory_deducted_quantity,
        inventory_product_id, created_at, updated_at
      ) VALUES (?, 'prod-a', 'Product A', 100, ?, ?, 0, ?, ?, ?, 'prod-a', ?, ?)
    `).run(target.id, quantity, quantity * 100, quantity * 100, status, quantity, now(), now());
    db.prepare('UPDATE products SET stock_quantity = stock_quantity - ? WHERE id = ?').run(
      quantity,
      'prod-a',
    );
    const item = db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(target.id) as any;
    db.prepare(`
      INSERT INTO bills (
        bill_number, order_id, subtotal, total, paid_amount, balance,
        payment_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 0, ?, 'unpaid', ?, ?)
    `).run(
      `INV-DIFF-${suffix}`,
      target.id,
      quantity * 100,
      quantity * 100,
      quantity * 100,
      now(),
      now(),
    );
    return { orderId: target.id, itemId: item.id };
  };
  const differentialEdit = (targetOrderId: any, authorization: string, items: any[], key: string) =>
    api(baseUrl, `/api/orders/${targetOrderId}/edit`, {
      method: 'PATCH',
      headers: { ...cashier, 'Idempotency-Key': key },
      body: { authorization, items },
    });
  const seedPaidOrder = (suffix: string) => {
    const timestamp = now();
    db.prepare(`
      INSERT INTO orders (order_number, type, status, subtotal, tax_amount, total, created_at, updated_at)
      VALUES (?, 'takeaway', 'completed', 200, 0, 200, ?, ?)
    `).run(`ORD-PAID-${suffix}`, timestamp, timestamp);
    const target = db
      .prepare('SELECT id FROM orders WHERE order_number = ?')
      .get(`ORD-PAID-${suffix}`) as any;
    db.prepare(`
      INSERT INTO order_items (
        order_id, product_id, product_name, unit_price, quantity,
        subtotal, tax_amount, total, status, inventory_deducted_quantity,
        inventory_product_id, created_at, updated_at
      ) VALUES (?, 'prod-a', 'Product A', 100, 1, 100, 0, 100, 'completed', 1, 'prod-a', ?, ?)
    `).run(target.id, timestamp, timestamp);
    const itemA = db
      .prepare("SELECT id FROM order_items WHERE order_id = ? AND product_id = 'prod-a'")
      .get(target.id) as any;
    db.prepare(`
      INSERT INTO order_items (
        order_id, product_id, product_name, unit_price, quantity,
        subtotal, tax_amount, total, status, inventory_deducted_quantity,
        inventory_product_id, created_at, updated_at
      ) VALUES (?, 'prod-b', 'Product B', 50, 2, 100, 0, 100, 'completed', 2, 'prod-b', ?, ?)
    `).run(target.id, timestamp, timestamp);
    const itemB = db
      .prepare("SELECT id FROM order_items WHERE order_id = ? AND product_id = 'prod-b'")
      .get(target.id) as any;
    db.prepare("UPDATE products SET stock_quantity = stock_quantity - 1 WHERE id = 'prod-a'").run();
    db.prepare("UPDATE products SET stock_quantity = stock_quantity - 2 WHERE id = 'prod-b'").run();
    db.prepare(`
      INSERT INTO bills (
        bill_number, order_id, subtotal, total, paid_amount, balance,
        payment_status, payment_details, paid_at, created_at, updated_at
      ) VALUES (?, ?, 200, 200, 200, 0, 'paid', ?, ?, ?, ?)
    `).run(
      `INV-PAID-${suffix}`,
      target.id,
      JSON.stringify([{ method: 'cash', amount: 200, timestamp }]),
      timestamp,
      timestamp,
      timestamp,
    );
    const bill = db.prepare('SELECT id FROM bills WHERE order_id = ?').get(target.id) as any;
    return { orderId: target.id, billId: bill.id, itemAId: itemA.id, itemBId: itemB.id };
  };
  const paidEdit = (
    targetOrderId: number,
    authorization: string,
    items: any[],
    key: string,
    extra: any = {},
  ) =>
    api(baseUrl, `/api/orders/${targetOrderId}/edit`, {
      method: 'PATCH',
      headers: { ...cashier, 'Idempotency-Key': key },
      body: { authorization, items, ...extra },
    });

  try {
    const missing = await edit('', [], 'missing-auth');
    assertEqualOrThrow(missing.status, 400, 'missing authorization is rejected');

    const invalid = await edit(
      'invalid-token-value-that-is-long-enough-to-look-real',
      [],
      'invalid-auth',
    );
    assertEqualOrThrow(invalid.status, 403, 'invalid authorization is rejected');

    const wrongOrder = grant(orderId + 999);
    const wrong = await edit(
      wrongOrder,
      [{ id: itemId, product_id: 'prod-a', quantity: 3 }],
      'wrong-order',
    );
    assertEqualOrThrow(wrong.status, 403, 'authorization for another order is rejected');

    const rollbackGrant = grant();
    const rollback = await edit(
      rollbackGrant,
      [
        { id: itemId, product_id: 'prod-a', quantity: 3 },
        { product_id: 'missing-product', quantity: 1 },
      ],
      'rollback',
    );
    assertEqualOrThrow(rollback.status, 404, 'invalid product rejects the edit');
    const originalItem = db
      .prepare('SELECT quantity, status FROM order_items WHERE id = ?')
      .get(itemId) as any;
    assertEqualOrThrow(originalItem.quantity, 2, 'rollback preserves original quantity');
    assertEqualOrThrow(originalItem.status, 'pending', 'rollback preserves original item status');
    const stockAfterRollback = Number(
      (db.prepare('SELECT stock_quantity FROM products WHERE id = ?').get('prod-a') as any)
        .stock_quantity,
    );
    assertEqualOrThrow(stockAfterRollback, 48, 'rollback preserves inventory');

    const reusedGrant = grant();
    const firstKey = 'secure-edit-first';
    const first = await edit(
      reusedGrant,
      [
        { id: itemId, product_id: 'prod-a', quantity: 3 },
        { product_id: 'prod-b', quantity: 2, special_instructions: 'No onion' },
      ],
      firstKey,
      { special_instructions: 'Table 1' },
    );
    assertEqualOrThrow(first.status, 200, 'secure edit succeeds');
    assertEqualOrThrow(first.data.invoiceNumber, 'INV-SECURE-1', 'invoice number is preserved');
    const updatedOrder = db
      .prepare('SELECT subtotal, total FROM orders WHERE id = ?')
      .get(orderId) as any;
    assertEqualOrThrow(
      updatedOrder.subtotal,
      400,
      'subtotal includes quantity changes and added products',
    );
    assertEqualOrThrow(updatedOrder.total, 400, 'order total is recalculated');
    const bill = db
      .prepare('SELECT total, balance FROM bills WHERE order_id = ?')
      .get(orderId) as any;
    assertEqualOrThrow(bill.total, 400, 'unpaid bill total is synchronized');
    assertEqualOrThrow(bill.balance, 400, 'unpaid bill balance is synchronized');
    const stockA = Number(
      (db.prepare('SELECT stock_quantity FROM products WHERE id = ?').get('prod-a') as any)
        .stock_quantity,
    );
    const stockB = Number(
      (db.prepare('SELECT stock_quantity FROM products WHERE id = ?').get('prod-b') as any)
        .stock_quantity,
    );
    assertEqualOrThrow(stockA, 47, 'quantity increase deducts one additional product unit');
    assertEqualOrThrow(stockB, 48, 'adding Product B deducts its quantity');

    const replay = await edit(
      reusedGrant,
      [
        { id: itemId, product_id: 'prod-a', quantity: 3 },
        { product_id: 'prod-b', quantity: 2, special_instructions: 'No onion' },
      ],
      firstKey,
      { special_instructions: 'Table 1' },
    );
    assertEqualOrThrow(replay.status, 200, 'same idempotency key replay succeeds');
    assertEqualOrThrow(replay.data.invoiceNumber, 'INV-SECURE-1', 'replay preserves invoice');

    const reuse = await edit(
      reusedGrant,
      [{ id: itemId, product_id: 'prod-a', quantity: 4 }],
      'reuse-auth',
    );
    assertEqualOrThrow(reuse.status, 403, 'consumed authorization cannot be reused');

    {
      const pending = seedDifferentialOrder('UNCHANGED-PENDING', 'pending', 2);
      const unchangedGrant = grant(pending.orderId);
      const unchanged = await differentialEdit(
        pending.orderId,
        unchangedGrant,
        [{ id: pending.itemId, product_id: 'prod-a', quantity: 2 }],
        'unchanged-pending',
      );
      assertEqualOrThrow(unchanged.status, 200, 'unchanged pending item succeeds');
      const unchangedRow = db
        .prepare('SELECT id, status, quantity FROM order_items WHERE id = ?')
        .get(pending.itemId) as any;
      assertEqualOrThrow(
        String(unchangedRow.id),
        String(pending.itemId),
        'pending item ID is preserved',
      );
      assertEqualOrThrow(unchangedRow.status, 'pending', 'pending kitchen status is preserved');
      assertEqualOrThrow(unchangedRow.quantity, 2, 'pending quantity is unchanged');
    }

    {
      const started = seedDifferentialOrder('UNCHANGED-STARTED', 'preparing', 2);
      const startedGrant = grant(started.orderId);
      const unchanged = await differentialEdit(
        started.orderId,
        startedGrant,
        [{ id: started.itemId, product_id: 'prod-a', quantity: 2 }],
        'unchanged-started',
      );
      assertEqualOrThrow(unchanged.status, 200, 'unchanged started item succeeds');
      const startedRow = db
        .prepare('SELECT id, status FROM order_items WHERE id = ?')
        .get(started.itemId) as any;
      assertEqualOrThrow(
        String(startedRow.id),
        String(started.itemId),
        'started item ID is preserved',
      );
      assertEqualOrThrow(startedRow.status, 'preparing', 'started kitchen status is preserved');
    }

    {
      const pending = seedDifferentialOrder('REMOVE-PENDING', 'pending', 2);
      const stockBefore = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod-a'").get() as any)
          .stock_quantity,
      );
      const removeGrant = grant(pending.orderId);
      const removed = await differentialEdit(pending.orderId, removeGrant, [], 'remove-pending');
      assertEqualOrThrow(removed.status, 200, 'pending item removal succeeds');
      const removedRow = db
        .prepare('SELECT status FROM order_items WHERE id = ?')
        .get(pending.itemId) as any;
      assertEqualOrThrow(removedRow.status, 'cancelled', 'pending removal uses cancellation');
      const stockAfter = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod-a'").get() as any)
          .stock_quantity,
      );
      assertEqualOrThrow(stockAfter, stockBefore + 2, 'pending removal restores consumed stock');
      const audit = db
        .prepare(
          "SELECT action FROM order_audit_log WHERE order_id = ? AND order_item_id = ? AND action = 'item_cancelled'",
        )
        .get(pending.orderId, pending.itemId) as any;
      assertEqualOrThrow(
        audit?.action,
        'item_cancelled',
        'pending removal records cancellation audit',
      );
    }

    {
      const started = seedDifferentialOrder('REMOVE-STARTED', 'preparing', 2);
      const stockBefore = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod-a'").get() as any)
          .stock_quantity,
      );
      const removeGrant = grant(started.orderId);
      const removed = await differentialEdit(started.orderId, removeGrant, [], 'remove-started');
      assertEqualOrThrow(removed.status, 200, 'started item removal succeeds');
      const removedRow = db
        .prepare('SELECT status FROM order_items WHERE id = ?')
        .get(started.itemId) as any;
      assertEqualOrThrow(removedRow.status, 'voided', 'started removal uses void');
      const adjustment = db
        .prepare(
          "SELECT quantity, status FROM order_items WHERE order_id = ? AND status = 'void_adjustment'",
        )
        .get(started.orderId) as any;
      assertEqualOrThrow(
        adjustment?.status,
        'void_adjustment',
        'started removal creates mirrored adjustment',
      );
      assertEqualOrThrow(adjustment?.quantity, 2, 'mirrored adjustment preserves removed quantity');
      const stockAfter = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod-a'").get() as any)
          .stock_quantity,
      );
      assertEqualOrThrow(
        stockAfter,
        stockBefore,
        'started removal does not restore consumed stock',
      );
      const audit = db
        .prepare(
          "SELECT action FROM order_audit_log WHERE order_id = ? AND order_item_id = ? AND action = 'item_voided'",
        )
        .get(started.orderId, started.itemId) as any;
      assertEqualOrThrow(audit?.action, 'item_voided', 'started removal records void audit');
    }

    {
      const started = seedDifferentialOrder('STARTED-INCREASE', 'preparing', 2);
      const stockBefore = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod-a'").get() as any)
          .stock_quantity,
      );
      const increaseGrant = grant(started.orderId);
      const increased = await differentialEdit(
        started.orderId,
        increaseGrant,
        [{ id: started.itemId, product_id: 'prod-a', quantity: 5 }],
        'started-increase',
      );
      assertEqualOrThrow(increased.status, 200, 'started quantity increase succeeds');
      const original = db
        .prepare('SELECT status, quantity FROM order_items WHERE id = ?')
        .get(started.itemId) as any;
      assertEqualOrThrow(original.status, 'preparing', 'started original keeps kitchen status');
      assertEqualOrThrow(original.quantity, 2, 'started original quantity remains unchanged');
      const extra = db
        .prepare('SELECT quantity, status FROM order_items WHERE order_id = ? AND id != ?')
        .get(started.orderId, started.itemId) as any;
      assertEqualOrThrow(extra.quantity, 3, 'started increase creates only delta quantity');
      assertEqualOrThrow(extra.status, 'pending', 'started increase extra work is pending');
      const stockAfter = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod-a'").get() as any)
          .stock_quantity,
      );
      assertEqualOrThrow(stockAfter, stockBefore - 3, 'started increase deducts only delta');
    }

    {
      const started = seedDifferentialOrder('STARTED-DECREASE', 'preparing', 3);
      const stockBefore = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod-a'").get() as any)
          .stock_quantity,
      );
      const decreaseGrant = grant(started.orderId);
      const decreased = await differentialEdit(
        started.orderId,
        decreaseGrant,
        [{ id: started.itemId, product_id: 'prod-a', quantity: 1 }],
        'started-decrease',
      );
      assertEqualOrThrow(decreased.status, 200, 'started quantity decrease succeeds');
      const original = db
        .prepare('SELECT status, quantity FROM order_items WHERE id = ?')
        .get(started.itemId) as any;
      assertEqualOrThrow(original.status, 'preparing', 'started decrease preserves kitchen status');
      assertEqualOrThrow(original.quantity, 1, 'started decrease updates existing line quantity');
      const stockAfter = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod-a'").get() as any)
          .stock_quantity,
      );
      assertEqualOrThrow(
        stockAfter,
        stockBefore,
        'started decrease does not restore consumed stock',
      );
    }

    {
      const grantForNew = grant(orderId);
      const added = await edit(
        grantForNew,
        [{ product_id: 'prod-b', quantity: 1, special_instructions: 'Differential add' }],
        'differential-new',
      );
      assertEqualOrThrow(added.status, 200, 'genuinely new product is added');
      const activeNew = db
        .prepare(
          "SELECT quantity, status FROM order_items WHERE order_id = ? AND product_id = 'prod-b' AND status NOT IN ('cancelled','voided','void_adjustment')",
        )
        .all(orderId) as any[];
      assertEqualOrThrow(activeNew.length, 1, 'adding creates only one new item');
      assertEqualOrThrow(activeNew[0].quantity, 1, 'new item has requested quantity');
      assertEqualOrThrow(activeNew[0].status, 'pending', 'new kitchen item starts pending');
    }

    const cashSessionId = Number(
      db
        .prepare(`
          INSERT INTO cash_sessions (
            opened_by, opened_by_name, opened_at, opening_float_cents, status
          ) VALUES ('cashier-edit', 'Cashier Edit', ?, 0, 'open')
        `)
        .run(now()).lastInsertRowid,
    );

    {
      const paid = seedPaidOrder('NO-SESSION');
      const items = [
        { id: paid.itemAId, product_id: 'prod-a', quantity: 1 },
        { id: paid.itemBId, product_id: 'prod-b', quantity: 2 },
        { product_id: 'prod-b', quantity: 1 },
      ];
      db.prepare("UPDATE cash_sessions SET status = 'closed', closed_at = ? WHERE id = ?").run(
        now(),
        cashSessionId,
      );
      const blocked = await paidEdit(paid.orderId, grant(paid.orderId), items, 'paid-no-session', {
        preview: true,
      });
      assertEqualOrThrow(blocked.status, 409, 'paid cash adjustment requires an open session');
      assertEqualOrThrow(
        blocked.data.code,
        'cash_session_required',
        'missing open cash session has a stable error code',
      );
      db.prepare("UPDATE cash_sessions SET status = 'open', closed_at = NULL WHERE id = ?").run(
        cashSessionId,
      );
    }

    {
      const paid = seedPaidOrder('INCREASE');
      const items = [
        { id: paid.itemAId, product_id: 'prod-a', quantity: 1 },
        { id: paid.itemBId, product_id: 'prod-b', quantity: 2 },
        { product_id: 'prod-b', quantity: 1 },
      ];
      const authorization = grant(paid.orderId);
      const preview = await paidEdit(paid.orderId, authorization, items, 'paid-up-preview', {
        preview: true,
      });
      assertEqualOrThrow(preview.status, 200, 'paid increase preview succeeds');
      assertEqualOrThrow(
        preview.data.originalTotal,
        200,
        'preview reports the original bill total',
      );
      assertEqualOrThrow(
        preview.data.updatedTotal,
        250,
        'preview calculates the updated bill total',
      );
      assertEqualOrThrow(
        preview.data.adjustment.type,
        'collect',
        'preview requests cash collection',
      );
      assertEqualOrThrow(
        preview.data.adjustment.amount,
        50,
        'preview calculates 50 in additional cash',
      );
      const stockBBefore = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod-b'").get() as any)
          .stock_quantity,
      );

      const confirmation = {
        confirmed: true,
        type: 'collect',
        amountMinor: preview.data.adjustment.amountMinor,
        previewFingerprint: preview.data.previewFingerprint,
      };
      const commit = await paidEdit(paid.orderId, authorization, items, 'paid-up-commit', {
        financial_confirmation: confirmation,
      });
      assertEqualOrThrow(commit.status, 200, 'paid increase commits');
      assertEqualOrThrow(
        commit.data.invoiceNumber,
        'INV-PAID-INCREASE',
        'original invoice number is kept',
      );
      const bill = db
        .prepare(
          'SELECT total, paid_amount, balance, payment_status, payment_details FROM bills WHERE id = ?',
        )
        .get(paid.billId) as any;
      const payments = JSON.parse(bill.payment_details);
      assertEqualOrThrow(bill.total, 250, 'increased bill total is stored');
      assertEqualOrThrow(bill.paid_amount, 250, 'additional cash is included in gross paid amount');
      assertEqualOrThrow(bill.balance, 0, 'increased bill remains fully paid');
      assertEqualOrThrow(bill.payment_status, 'paid', 'increased bill remains paid');
      assertEqualOrThrow(payments.length, 2, 'one additional payment line is appended');
      assertEqualOrThrow(
        payments[1].amount,
        50,
        'additional payment records the actual difference',
      );
      assertEqualOrThrow(
        payments[1].cash_session_id,
        cashSessionId,
        'additional payment is tied to the open cash session',
      );
      assertEqualOrThrow(
        Number(
          (db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod-b'").get() as any)
            .stock_quantity,
        ),
        stockBBefore - 1,
        'adding the paid-order item deducts inventory once',
      );
      const replay = await paidEdit(paid.orderId, authorization, items, 'paid-up-commit', {
        financial_confirmation: confirmation,
      });
      assertEqualOrThrow(replay.status, 200, 'duplicate paid edit is idempotently replayed');
      assertEqualOrThrow(
        JSON.parse(
          (db.prepare('SELECT payment_details FROM bills WHERE id = ?').get(paid.billId) as any)
            .payment_details,
        ).length,
        2,
        'replay does not duplicate the additional payment',
      );
      const secondCorrection = await paidEdit(
        paid.orderId,
        grant(paid.orderId),
        items,
        'paid-up-second-correction',
      );
      assertEqualOrThrow(
        secondCorrection.status,
        409,
        'a second paid-order correction is rejected',
      );
    }

    {
      const reportWindow: [string, string] = ['2000-01-01 00:00:00', '2100-01-01 00:00:00'];
      const reportCashTotal = () =>
        Number(
          (paymentMethodBreakdown(db, { explicitWindow: reportWindow }) as any[]).find(
            (row) => row.method.toLowerCase() === 'cash',
          )?.total || 0,
        );
      const reportBefore = reportCashTotal();
      const paid = seedPaidOrder('DECREASE');
      const items = [
        { id: paid.itemAId, product_id: 'prod-a', quantity: 1 },
        { id: paid.itemBId, product_id: 'prod-b', quantity: 1 },
      ];
      const authorization = grant(paid.orderId);
      const preview = await paidEdit(paid.orderId, authorization, items, 'paid-down-preview', {
        preview: true,
      });
      assertEqualOrThrow(preview.status, 200, 'paid decrease preview succeeds');
      assertEqualOrThrow(
        preview.data.updatedTotal,
        150,
        'preview calculates the reduced bill total',
      );
      assertEqualOrThrow(preview.data.adjustment.type, 'refund', 'preview requests cash return');
      assertEqualOrThrow(
        preview.data.adjustment.amount,
        50,
        'preview calculates the 50 cash refund',
      );
      const stockBBefore = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod-b'").get() as any)
          .stock_quantity,
      );
      const confirmation = {
        confirmed: true,
        type: 'refund',
        amountMinor: preview.data.adjustment.amountMinor,
        previewFingerprint: preview.data.previewFingerprint,
      };
      const commit = await paidEdit(paid.orderId, authorization, items, 'paid-down-commit', {
        financial_confirmation: confirmation,
      });
      assertEqualOrThrow(commit.status, 200, 'paid decrease commits');
      assertEqualOrThrow(
        commit.data.financialAdjustment.type,
        'refund',
        'commit response reports the refund adjustment',
      );
      const bill = db
        .prepare(
          'SELECT total, paid_amount, balance, payment_status, payment_details FROM bills WHERE id = ?',
        )
        .get(paid.billId) as any;
      const refund = db
        .prepare('SELECT amount_cents, method, cash_session_id FROM refunds WHERE bill_id = ?')
        .get(paid.billId) as any;
      assertEqualOrThrow(bill.total, 150, 'reduced bill total is stored');
      assertEqualOrThrow(bill.paid_amount, 200, 'gross paid amount history is preserved');
      assertEqualOrThrow(bill.balance, 0, 'reduced bill remains fully paid');
      assertEqualOrThrow(bill.payment_status, 'paid', 'reduced bill remains paid');
      assertEqualOrThrow(
        JSON.parse(bill.payment_details).length,
        1,
        'historical payment line is preserved',
      );
      assertEqualOrThrow(
        refund.amount_cents,
        preview.data.adjustment.amountMinor,
        'refund is recorded once',
      );
      assertEqualOrThrow(refund.method, 'cash', 'refund uses the supported cash method');
      assertEqualOrThrow(
        refund.cash_session_id,
        cashSessionId,
        'refund is tied to the open cash session',
      );
      const refunds = db
        .prepare(
          'SELECT COUNT(*) AS count, SUM(amount_cents) AS total FROM refunds WHERE bill_id = ?',
        )
        .get(paid.billId) as any;
      assertEqualOrThrow(refunds.count, 1, 'financial reporting has one refund record');
      assertEqualOrThrow(
        refunds.total,
        preview.data.adjustment.amountMinor,
        'refund amount is not duplicated',
      );
      assertEqualOrThrow(
        Number((reportCashTotal() - reportBefore).toFixed(2)),
        150,
        'cash report nets the historical payment and refund exactly once',
      );
      const stockAfterRefund = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod-b'").get() as any)
          .stock_quantity,
      );
      assertEqualOrThrow(
        stockAfterRefund,
        stockBBefore,
        'reducing a completed quantity does not restore consumed inventory',
      );
    }

    {
      const paid = seedPaidOrder('EQUAL');
      const items = [
        { id: paid.itemAId, product_id: 'prod-a', quantity: 1 },
        { id: paid.itemBId, product_id: 'prod-b', quantity: 2 },
      ];
      const authorization = grant(paid.orderId);
      const preview = await paidEdit(paid.orderId, authorization, items, 'paid-equal-preview', {
        preview: true,
      });
      assertEqualOrThrow(preview.status, 200, 'equal-total preview succeeds');
      assertEqualOrThrow(
        preview.data.adjustment.type,
        'none',
        'equal-total edit needs no adjustment',
      );
      const commit = await paidEdit(paid.orderId, authorization, items, 'paid-equal-commit', {
        financial_confirmation: {
          confirmed: true,
          type: 'none',
          amountMinor: 0,
          previewFingerprint: preview.data.previewFingerprint,
        },
      });
      assertEqualOrThrow(commit.status, 200, 'equal-total edit commits');
      const bill = db
        .prepare('SELECT total, paid_amount, balance, payment_details FROM bills WHERE id = ?')
        .get(paid.billId) as any;
      assertEqualOrThrow(bill.total, 200, 'equal-total bill remains unchanged');
      assertEqualOrThrow(bill.paid_amount, 200, 'equal-total gross paid amount remains unchanged');
      assertEqualOrThrow(bill.balance, 0, 'equal-total bill remains settled');
      assertEqualOrThrow(
        JSON.parse(bill.payment_details).length,
        1,
        'equal-total edit creates no payment',
      );
      assertEqualOrThrow(
        Number(
          (
            db
              .prepare('SELECT COUNT(*) AS count FROM refunds WHERE bill_id = ?')
              .get(paid.billId) as any
          ).count,
        ),
        0,
        'equal-total edit creates no refund',
      );
      const secondCorrection = await paidEdit(
        paid.orderId,
        grant(paid.orderId),
        items,
        'paid-equal-second',
      );
      assertEqualOrThrow(
        secondCorrection.status,
        409,
        'equal-total correction also consumes the one-correction allowance',
      );
    }

    {
      const paid = seedPaidOrder('STALE');
      const items = [
        { id: paid.itemAId, product_id: 'prod-a', quantity: 1 },
        { id: paid.itemBId, product_id: 'prod-b', quantity: 2 },
        { product_id: 'prod-b', quantity: 1 },
      ];
      const authorization = grant(paid.orderId);
      const preview = await paidEdit(paid.orderId, authorization, items, 'paid-stale-preview', {
        preview: true,
      });
      assertEqualOrThrow(preview.status, 200, 'stale quote setup preview succeeds');
      db.prepare('UPDATE orders SET updated_at = ? WHERE id = ?').run(
        '2099-01-01 00:00:00',
        paid.orderId,
      );
      const stale = await paidEdit(paid.orderId, authorization, items, 'paid-stale-commit', {
        financial_confirmation: {
          confirmed: true,
          type: 'collect',
          amountMinor: preview.data.adjustment.amountMinor,
          previewFingerprint: preview.data.previewFingerprint,
        },
      });
      assertEqualOrThrow(stale.status, 409, 'confirmation with a changed order is rejected');
      assertEqualOrThrow(
        stale.data.code,
        'PAID_ORDER_PREVIEW_STALE',
        'stale preview has a clear error code',
      );
    }

    {
      const paid = seedPaidOrder('ROLLBACK');
      const items = [
        { id: paid.itemAId, product_id: 'prod-a', quantity: 2 },
        { id: paid.itemBId, product_id: 'prod-b', quantity: 2 },
      ];
      const authorization = grant(paid.orderId);
      const preview = await paidEdit(paid.orderId, authorization, items, 'paid-rollback-preview', {
        preview: true,
      });
      assertEqualOrThrow(preview.status, 200, 'rollback setup preview succeeds');
      const stockBefore = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod-a'").get() as any)
          .stock_quantity,
      );
      db.exec(`
        CREATE TRIGGER fail_paid_edit_bill_update
        BEFORE UPDATE ON bills
        WHEN OLD.id = ${Number(paid.billId)}
        BEGIN
          SELECT RAISE(ABORT, 'intentional paid edit rollback test');
        END;
      `);
      const failed = await paidEdit(paid.orderId, authorization, items, 'paid-rollback-commit', {
        financial_confirmation: {
          confirmed: true,
          type: 'collect',
          amountMinor: preview.data.adjustment.amountMinor,
          previewFingerprint: preview.data.previewFingerprint,
        },
      });
      db.exec('DROP TRIGGER fail_paid_edit_bill_update');
      assertEqualOrThrow(failed.status, 500, 'failed bill update rejects the transaction');
      assertEqualOrThrow(
        (db.prepare('SELECT quantity FROM order_items WHERE id = ?').get(paid.itemAId) as any)
          .quantity,
        1,
        'failed financial update rolls back item changes',
      );
      assertEqualOrThrow(
        Number(
          (db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod-a'").get() as any)
            .stock_quantity,
        ),
        stockBefore,
        'failed financial update rolls back inventory',
      );
      assertEqualOrThrow(
        Number(
          (
            db
              .prepare('SELECT COUNT(*) AS count FROM refunds WHERE bill_id = ?')
              .get(paid.billId) as any
          ).count,
        ),
        0,
        'failed transaction creates no refund',
      );
      assertEqualOrThrow(
        Number(
          (
            db
              .prepare(
                "SELECT COUNT(*) AS count FROM order_audit_log WHERE order_id = ? AND action = 'paid_order_edit_adjusted'",
              )
              .get(paid.orderId) as any
          ).count,
        ),
        0,
        'failed transaction writes no successful-correction marker',
      );
    }

    const conflictKey = 'secure-edit-conflict';
    const conflictGrant = grant();
    const conflict = await edit(
      conflictGrant,
      [{ id: itemId, product_id: 'prod-a', quantity: 2 }],
      conflictKey,
      { expected_edit_version: 0 },
    );
    assertEqualOrThrow(conflict.status, 409, 'stale edit version is rejected');

    const paidOrderGrant = createOwnerPinAuthorization(
      {
        userId: 'cashier-edit',
        sessionId: 'cashier-session-edit',
        operation: 'order.edit',
        orderId: String(orderId),
      },
      'owner-edit',
    ).token;
    db.prepare(
      "UPDATE bills SET payment_status = 'paid', paid_amount = total WHERE order_id = ?",
    ).run(orderId);
    const paid = await edit(paidOrderGrant, [], 'paid-order');
    assertEqualOrThrow(paid.status, 409, 'paid order is rejected');

    // Authorization check must run before leaking order existence (403, not 404).
    const unauthMissing = await api(baseUrl, '/api/orders/999999/edit', {
      method: 'PATCH',
      headers: { ...cashier, 'Idempotency-Key': 'unauth-missing-order' },
      body: {
        authorization: 'invalid-token-value-that-is-long-enough-to-look-real',
        items: [],
      },
    });
    assertEqualOrThrow(
      unauthMissing.status,
      403,
      'invalid authorization is rejected before checking order existence',
    );
    assertEqualOrThrow(
      unauthMissing.data.code,
      'owner_authorization_invalid',
      'invalid authorization returns owner_authorization_invalid code',
    );

    // Rollback retains grant for one valid retry, then commit consumes it.
    {
      const retryOrder = seedDifferentialOrder('RETRY-ROLLBACK', 'pending', 2);
      const retryGrant = grant(retryOrder.orderId);
      const failedEdit = await differentialEdit(
        retryOrder.orderId,
        retryGrant,
        [
          { id: retryOrder.itemId, product_id: 'prod-a', quantity: 3 },
          { product_id: 'missing-product', quantity: 1 },
        ],
        'retry-rollback-fail',
      );
      assertEqualOrThrow(failedEdit.status, 404, 'invalid product fails and rolls back');

      const retryOk = await differentialEdit(
        retryOrder.orderId,
        retryGrant,
        [{ id: retryOrder.itemId, product_id: 'prod-a', quantity: 3 }],
        'retry-rollback-ok',
      );
      assertEqualOrThrow(retryOk.status, 200, 'rolled-back edit retains grant for one retry');
      assertEqualOrThrow(
        Number(retryOk.data.bill?.total),
        300,
        'edit response includes updated bill total matching DB',
      );

      const retryReuse = await differentialEdit(
        retryOrder.orderId,
        retryGrant,
        [{ id: retryOrder.itemId, product_id: 'prod-a', quantity: 4 }],
        'retry-rollback-reuse',
      );
      assertEqualOrThrow(retryReuse.status, 403, 'committed edit consumes grant');
    }

    // Item-level discount is preserved across pending quantity edit and synced to bill.
    {
      const discountedOrder = seedDifferentialOrder('ITEM-DISC-KEEP', 'pending', 2);
      db.prepare(
        'UPDATE order_items SET discount_amount = 20, subtotal = 180, total = 180 WHERE id = ?',
      ).run(discountedOrder.itemId);
      db.prepare('UPDATE orders SET subtotal = 180, total = 180 WHERE id = ?').run(
        discountedOrder.orderId,
      );
      db.prepare(
        'UPDATE bills SET subtotal = 180, total = 180, balance = 180 WHERE order_id = ?',
      ).run(discountedOrder.orderId);
      db.prepare(
        `INSERT INTO order_audit_log (order_id, order_item_id, actor_user_id, action, details_json, created_at)
         VALUES (?, ?, 'owner-edit', 'item_discount_applied', ?, ?)`,
      ).run(
        discountedOrder.orderId,
        discountedOrder.itemId,
        JSON.stringify({ discount_type: 'percentage', discount_value: 10 }),
        now(),
      );

      const discEdit = await differentialEdit(
        discountedOrder.orderId,
        grant(discountedOrder.orderId),
        [{ id: discountedOrder.itemId, product_id: 'prod-a', quantity: 3 }],
        'item-disc-keep',
      );
      assertEqualOrThrow(discEdit.status, 200, 'editing discounted pending meal succeeds');
      const activeEditedItem = db
        .prepare(
          "SELECT quantity, discount_amount, subtotal, total FROM order_items WHERE order_id = ? AND status = 'pending'",
        )
        .get(discountedOrder.orderId) as any;
      assertEqualOrThrow(activeEditedItem.quantity, 3, 'edited meal quantity persisted');
      assertEqualOrThrow(
        activeEditedItem.discount_amount,
        30,
        '10% item discount scaled to 3 units',
      );
      assertEqualOrThrow(
        activeEditedItem.total,
        270,
        'edited meal total reflects preserved discount',
      );
      const syncedBill = db
        .prepare('SELECT total, balance FROM bills WHERE order_id = ?')
        .get(discountedOrder.orderId) as any;
      assertEqualOrThrow(syncedBill.total, 270, 'unpaid bill synced to discounted total');
      assertEqualOrThrow(syncedBill.balance, 270, 'unpaid bill balance synced');
      assertEqualOrThrow(Number(discEdit.data.bill?.total), 270, 'response bill matches DB total');
    }

    // Unreleased scheduled order edit must not over-restore stock that was never deducted.
    {
      const ts = now();
      const stockBefore = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod-a'").get() as any)
          .stock_quantity,
      );
      const schedOrderId = Number(
        db
          .prepare(
            `INSERT INTO orders (order_number, type, status, release_status, scheduled_for, subtotal, tax_amount, total, created_at, updated_at)
             VALUES ('ORD-SCHED-EDIT', 'takeaway', 'pending', 'scheduled', '2099-01-01T12:00:00Z', 200, 0, 200, ?, ?)`,
          )
          .run(ts, ts).lastInsertRowid,
      );
      const schedItemId = Number(
        db
          .prepare(
            `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, subtotal, tax_amount, total, status, inventory_deducted_quantity, inventory_product_id, created_at, updated_at)
             VALUES (?, 'prod-a', 'Product A', 100, 2, 200, 0, 200, 'pending', 2, 'prod-a', ?, ?)`,
          )
          .run(schedOrderId, ts, ts).lastInsertRowid,
      );
      db.prepare(
        `INSERT INTO bills (bill_number, order_id, subtotal, total, paid_amount, balance, payment_status, created_at, updated_at)
         VALUES ('INV-SCHED-EDIT', ?, 200, 200, 0, 200, 'unpaid', ?, ?)`,
      ).run(schedOrderId, ts, ts);

      const schedRes = await differentialEdit(
        schedOrderId,
        grant(schedOrderId),
        [{ id: schedItemId, product_id: 'prod-a', quantity: 1 }],
        'unreleased-sched-edit',
      );
      assertEqualOrThrow(schedRes.status, 200, 'unreleased scheduled order edit succeeds');
      const stockAfter = Number(
        (db.prepare("SELECT stock_quantity FROM products WHERE id = 'prod-a'").get() as any)
          .stock_quantity,
      );
      assertEqualOrThrow(
        stockAfter,
        stockBefore,
        'unreleased scheduled order edit does not restore undeducted stock',
      );
    }

    // Deactivated owner cannot authorize unpaid meal edits.
    {
      const inactiveOrder = seedDifferentialOrder('INACTIVE-OWNER', 'pending', 1);
      const inactiveGrant = grant(inactiveOrder.orderId);
      db.prepare("UPDATE users SET is_active = 0 WHERE id = 'owner-edit'").run();
      try {
        const rejected = await differentialEdit(
          inactiveOrder.orderId,
          inactiveGrant,
          [{ id: inactiveOrder.itemId, product_id: 'prod-a', quantity: 2 }],
          'inactive-owner-edit',
        );
        assertEqualOrThrow(
          rejected.status,
          403,
          'deactivated owner grant is rejected on unpaid edit',
        );
        assertEqualOrThrow(
          (
            db
              .prepare('SELECT quantity FROM order_items WHERE id = ?')
              .get(inactiveOrder.itemId) as any
          ).quantity,
          1,
          'deactivated owner rejection leaves order item unchanged',
        );
      } finally {
        db.prepare("UPDATE users SET is_active = 1 WHERE id = 'owner-edit'").run();
      }
    }

    // Complete edit-meals flow: invalid PIN leaves DB untouched; valid PIN authorizes
    // variant + addon + quantity edit; existing addons survive quantity edits; receipt prints
    // original order number + Arabic "متغير" marker.
    {
      const ts = now();
      db.prepare(`
        INSERT INTO products (id, category_id, name, price, tax_type, is_active, sort_order, track_inventory, stock_quantity, created_at, updated_at)
        VALUES ('prod-juice', 'cat-edit', 'Mango Juice', 50, 'none', 1, 3, 1, 40, ?, ?)
      `).run(ts, ts);
      db.prepare(`
        INSERT INTO product_variants (id, product_id, name, price, is_active, sort_order, track_inventory, stock_quantity, created_at, updated_at)
        VALUES
          ('var-small', 'prod-juice', 'Small', 50, 1, 1, 1, 20, ?, ?),
          ('var-large', 'prod-juice', 'Large', 80, 1, 2, 1, 20, ?, ?)
      `).run(ts, ts, ts, ts);
      db.prepare(`
        INSERT INTO addon_groups (id, name, is_active, sort_order, created_at, updated_at)
        VALUES ('grp-toppings', 'Toppings', 1, 1, ?, ?)
      `).run(ts, ts);
      db.prepare(`
        INSERT INTO addons (id, addon_group_id, name, price, is_active, sort_order, track_inventory, stock_quantity, created_at, updated_at)
        VALUES ('addon-honey', 'grp-toppings', 'Extra Honey', 15, 1, 1, 1, 30, ?, ?)
      `).run(ts, ts);
      db.prepare(`
        INSERT INTO addon_group_product (product_id, addon_group_id)
        VALUES ('prod-juice', 'grp-toppings')
      `).run();

      const originalOrderNumber = 'ORD-EDIT-MEAL-77';
      const mealOrderId = Number(
        db
          .prepare(
            `INSERT INTO orders (order_number, type, status, subtotal, tax_amount, total, created_at, updated_at)
             VALUES (?, 'takeaway', 'pending', 65, 0, 65, ?, ?)`,
          )
          .run(originalOrderNumber, ts, ts).lastInsertRowid,
      );
      const mealItemId = Number(
        db
          .prepare(
            `INSERT INTO order_items (
               order_id, product_id, product_name, unit_price, quantity,
               subtotal, tax_amount, total, status, variant_id, variant_selection,
               inventory_deducted_quantity, inventory_product_id, inventory_variant_id, created_at, updated_at
             ) VALUES (?, 'prod-juice', 'Mango Juice', 50, 1, 65, 0, 65, 'pending', 'var-small', ?, 1, 'prod-juice', 'var-small', ?, ?)`,
          )
          .run(mealOrderId, JSON.stringify({ id: 'var-small', name: 'Small', price: 50 }), ts, ts)
          .lastInsertRowid,
      );
      db.prepare(
        `INSERT INTO order_item_addons (order_item_id, addon_id, addon_name, price, quantity, inventory_deducted_quantity, created_at)
         VALUES (?, 'addon-honey', 'Extra Honey', 15, 1, 1, ?)`,
      ).run(mealItemId, ts);
      db.prepare(
        "UPDATE product_variants SET stock_quantity = stock_quantity - 1 WHERE id = 'var-small'",
      ).run();
      db.prepare(
        "UPDATE addons SET stock_quantity = stock_quantity - 1 WHERE id = 'addon-honey'",
      ).run();
      const mealBillId = Number(
        db
          .prepare(
            `INSERT INTO bills (bill_number, order_id, subtotal, total, paid_amount, balance, payment_status, created_at, updated_at)
             VALUES ('INV-EDIT-MEAL-77', ?, 65, 65, 0, 65, 'unpaid', ?, ?)`,
          )
          .run(mealOrderId, ts, ts).lastInsertRowid,
      );

      // Un-edited order receipt must NOT display "متغير"
      const beforePreview = await api(baseUrl, '/api/printers/print-bill', {
        method: 'POST',
        headers: cashier,
        body: { billId: mealBillId, preview: true, useUnicode: true, arabicShaping: true },
      });
      assertEqualOrThrow(beforePreview.status, 200, 'unedited receipt preview succeeds');
      assertOrThrow(
        !String(beforePreview.data.text || '').includes('متغير'),
        'unedited order receipt does not display متغير',
      );

      // Invalid Owner PIN is rejected with 403 and leaves order and inventory unchanged
      const badPin = await api(baseUrl, '/api/owner-pin/authorize', {
        method: 'POST',
        headers: cashier,
        body: { pin: '9999', operation: 'order.edit', orderId: String(mealOrderId) },
      });
      assertEqualOrThrow(badPin.status, 403, 'invalid Owner PIN is rejected');
      assertEqualOrThrow(
        Number((db.prepare('SELECT total FROM orders WHERE id = ?').get(mealOrderId) as any).total),
        65,
        'invalid PIN leaves order total unchanged',
      );

      // Valid Owner PIN grants authorization
      const goodPin = await api(baseUrl, '/api/owner-pin/authorize', {
        method: 'POST',
        headers: cashier,
        body: { pin: '1234', operation: 'order.edit', orderId: String(mealOrderId) },
      });
      assertEqualOrThrow(goodPin.status, 200, 'valid Owner PIN issues edit grant');

      // Edit quantity only first -> existing Extra Honey addon MUST be preserved!
      const qtyOnlyEdit = await api(baseUrl, `/api/orders/${mealOrderId}/edit`, {
        method: 'PATCH',
        headers: { ...cashier, 'Idempotency-Key': 'meal-qty-preserve-addon' },
        body: {
          authorization: goodPin.data.authorization,
          items: [{ id: mealItemId, product_id: 'prod-juice', quantity: 2 }],
        },
      });
      assertEqualOrThrow(qtyOnlyEdit.status, 200, 'quantity edit on meal with addon succeeds');
      assertEqualOrThrow(
        Number((db.prepare('SELECT total FROM orders WHERE id = ?').get(mealOrderId) as any).total),
        130,
        'quantity edit preserves existing addon price ((50 + 15) * 2 = 130)',
      );
      const qtyEditedItem = db
        .prepare("SELECT id FROM order_items WHERE order_id = ? AND status = 'pending'")
        .get(mealOrderId) as { id: number };
      assertEqualOrThrow(
        Number(
          (
            db
              .prepare('SELECT COUNT(*) AS count FROM order_item_addons WHERE order_item_id = ?')
              .get(qtyEditedItem.id) as any
          ).count,
        ),
        1,
        'existing addon row preserved after quantity edit',
      );

      // Now edit variant (Small 50 -> Large 80) AND quantity (2 -> 3) AND keep Extra Honey (+15) simultaneously
      const secondPin = await api(baseUrl, '/api/owner-pin/authorize', {
        method: 'POST',
        headers: cashier,
        body: { pin: '1234', operation: 'order.edit', orderId: String(mealOrderId) },
      });
      assertEqualOrThrow(secondPin.status, 200, 'second valid Owner PIN issues edit grant');
      const variantAndQtyEdit = await api(baseUrl, `/api/orders/${mealOrderId}/edit`, {
        method: 'PATCH',
        headers: { ...cashier, 'Idempotency-Key': 'meal-variant-and-qty' },
        body: {
          authorization: secondPin.data.authorization,
          items: [
            {
              id: qtyEditedItem.id,
              product_id: 'prod-juice',
              quantity: 3,
              variant_id: 'var-large',
              variant_selection: { id: 'var-large', name: 'Large', price: 80 },
              addons: [{ id: 'addon-honey', quantity: 1 }],
              special_instructions: 'No ice',
            },
          ],
        },
      });
      assertEqualOrThrow(
        variantAndQtyEdit.status,
        200,
        'simultaneous variant, addon, and quantity edit succeeds',
      );
      assertEqualOrThrow(
        variantAndQtyEdit.data.order.order_number,
        originalOrderNumber,
        'edited order preserves original order number',
      );
      assertEqualOrThrow(
        variantAndQtyEdit.data.order.is_edited,
        true,
        'edited order response flags is_edited = true',
      );
      assertEqualOrThrow(
        Number((db.prepare('SELECT total FROM orders WHERE id = ?').get(mealOrderId) as any).total),
        285,
        'order total reflects Large variant + addon * 3 ((80 + 15) * 3 = 285)',
      );
      assertEqualOrThrow(
        Number((db.prepare('SELECT total FROM bills WHERE id = ?').get(mealBillId) as any).total),
        285,
        'bill total synced to 285',
      );
      assertEqualOrThrow(
        Number(
          (
            db
              .prepare("SELECT stock_quantity FROM product_variants WHERE id = 'var-small'")
              .get() as any
          ).stock_quantity,
        ),
        20,
        'Small variant stock fully restored to 20',
      );
      assertEqualOrThrow(
        Number(
          (
            db
              .prepare("SELECT stock_quantity FROM product_variants WHERE id = 'var-large'")
              .get() as any
          ).stock_quantity,
        ),
        17,
        'Large variant stock deducted by 3 to 17',
      );
      assertEqualOrThrow(
        Number(
          (db.prepare("SELECT stock_quantity FROM addons WHERE id = 'addon-honey'").get() as any)
            .stock_quantity,
        ),
        27,
        'Extra Honey addon stock net-deducted by 3 to 27',
      );

      // Receipt preview for edited order shows original order number AND Arabic "متغير"
      const afterPreview = await api(baseUrl, '/api/printers/print-bill', {
        method: 'POST',
        headers: cashier,
        body: { billId: mealBillId, preview: true, useUnicode: true, arabicShaping: true },
      });
      assertEqualOrThrow(afterPreview.status, 200, 'edited receipt preview succeeds');
      const receiptText = String(afterPreview.data.text || '');
      assertOrThrow(
        receiptText.includes(originalOrderNumber),
        'edited receipt prints the exact original order number',
      );
      assertOrThrow(
        receiptText.includes('متغير'),
        'edited receipt clearly displays Arabic "متغير" marker',
      );
      assertOrThrow(receiptText.includes('285'), 'edited receipt prints the updated total');
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    closeDatabase();
    Module._load = originalLoad;
  }

  console.log('Secure order edit tests passed.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
