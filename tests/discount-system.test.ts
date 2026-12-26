/**
 * Discount System Tests
 *
 * Verifies that:
 * 1. Discount settings exist in the database after migration v7
 * 2. PATCH /api/orders/:id/discount validates type, value, and limits
 * 3. PATCH /api/orders/:id/discount calculates discount and updates totals
 * 4. PATCH /api/orders/:id/items/:itemId/discount validates and updates item
 * 5. Returns 404 for missing order/item
 *
 * Uses Electron runtime (via run-electron-node-test.cjs) because
 * better-sqlite3 is built for Electron's Node ABI.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/discount-system.test.ts
 */

const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

// Mock electron before any imports that reference it
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-discount-test-'));
const mockApp = {
  isPackaged: true,
  getPath: (name: string) => {
    if (name === 'userData') return testDir;
    if (name === 'documents') return testDir;
    return testDir;
  },
  getVersion: () => 'test',
};

Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') return { app: mockApp };
  return originalLoad.apply(this, arguments as any);
};

const express = require('express');
const { initDatabase, getDatabase, closeDatabase, now } = require('../main/db');
const { orderRoutes } = require('../main/routes/orders');
const { billRoutes } = require('../main/routes/bills');
const { createOwnerPinAuthorization } = require('../main/services/owner-pin-authorization');

function grant(operation: string, orderId: string): string {
  return createOwnerPinAuthorization(
    {
      userId: 'owner-disc-test',
      sessionId: 'owner-disc-test-session',
      operation,
      orderId: String(orderId),
    },
    'owner-disc-test',
  ).token;
}

// ── Test Helpers ──────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
let total = 0;

function assert(condition: boolean, message: string) {
  total++;
  if (condition) {
    passed++;
    console.log(`  ✓ ${message}`);
  } else {
    failed++;
    console.error(`  ✗ ${message}`);
  }
}

function assertEqual(actual: any, expected: any, message: string) {
  total++;
  if (actual === expected) {
    passed++;
    console.log(`  ✓ ${message}`);
  } else {
    failed++;
    console.error(
      `  ✗ ${message} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertIncludes(haystack: string, needle: string, message: string) {
  total++;
  if (haystack.includes(needle)) {
    passed++;
    console.log(`  ✓ ${message}`);
  } else {
    failed++;
    console.error(`  ✗ ${message} — "${haystack}" does not contain "${needle}"`);
  }
}

function assertGreaterThan(actual: number, expected: number, message: string) {
  total++;
  if (actual > expected) {
    passed++;
    console.log(`  ✓ ${message}`);
  } else {
    failed++;
    console.error(`  ✗ ${message} — expected > ${expected}, got ${actual}`);
  }
}

async function listen(app: any): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1');
    server.once('error', reject);
    server.once('listening', () => resolve(server));
  });
}

async function request(
  baseUrl: string,
  urlPath: string,
  options: Record<string, any> = {},
): Promise<{ status: number; data: any }> {
  const response = await (globalThis as any).fetch(baseUrl + urlPath, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await response.json();
  return { status: response.status, data };
}

function isNativeAbiMismatch(error: any): boolean {
  return (
    error?.code === 'ERR_DLOPEN_FAILED' &&
    String(error?.message || '').includes('NODE_MODULE_VERSION')
  );
}

// ── Expected discount settings ────────────────────────────────────────────────

const EXPECTED_DISCOUNT_SETTINGS: Record<string, string> = {
  discount_mode: 'percentage',
  discount_requires_approval: '0',
  discount_max_percentage: '25',
  discount_max_amount: '0',
};

// ── Setup ─────────────────────────────────────────────────────────────────────

function seedTestData() {
  const db = getDatabase();
  // Regional settings come from signup, never a fallback; seed one
  // explicitly so resolveRegionalSnapshot() resolves.
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES ('country', 'IN', ?) ON CONFLICT(key) DO UPDATE SET value='IN', updated_at=excluded.updated_at`,
  ).run(now());

  // Create a category and product for order items
  db.prepare(`INSERT INTO categories (id, name, sort_order) VALUES (?, ?, ?)`).run(
    'cat-disc',
    'Test Category',
    1,
  );
  db.prepare(
    `INSERT INTO products (id, category_id, name, price, is_active, sort_order) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run('prod-disc', 'cat-disc', 'Test Item', 500, 1, 1);

  // Real user row — order_audit_log.actor_user_id is a FK, so the mocked
  // auth identity below must resolve to an actual users row.
  db.prepare(
    `INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(
    'owner-disc-test',
    'Test Owner',
    'owner-disc-test@test.local',
    'unused',
    'owner',
    now(),
    now(),
  );

  // Create an order with a known total (500 for 1 item)
  db.prepare(
    `INSERT INTO orders (order_number, table_id, type, status, subtotal, tax_amount, total, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('ORD-DISC-001', null, 'takeaway', 'pending', 500, 0, 500, now(), now());
  const orderId = (
    db.prepare('SELECT id FROM orders WHERE order_number = ?').get('ORD-DISC-001') as any
  ).id;

  // Create order item
  db.prepare(
    `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, subtotal, tax_amount, total, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(orderId, 'prod-disc', 'Test Item', 500, 1, 500, 0, 500, 'pending', now(), now());

  const itemId = (db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(orderId) as any)
    .id;

  return { orderId, itemId };
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log('Discount System Tests');
  console.log('='.repeat(50));

  // Init database
  try {
    initDatabase();
  } catch (error: any) {
    if (isNativeAbiMismatch(error)) {
      console.log('  ⚠ Skipping: better-sqlite3 ABI mismatch (run via Electron)');
      process.exit(77); // exit code 77 = skip (GNU convention)
    }
    throw error;
  }

  const { orderId, itemId } = seedTestData();

  // Start Express server
  const app = express();
  app.use(express.json());
  // Mock auth middleware — must run before routes
  app.use((req: any, _res: any, next: any) => {
    req.user = {
      id: 'owner-disc-test',
      userId: 'owner-disc-test',
      jti: 'owner-disc-test-session',
      role: 'owner',
      name: 'Test Owner',
    };
    next();
  });
  app.use('/api/orders', orderRoutes);
  app.use('/api/bills', billRoutes);
  const server = await listen(app);
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // ── Test 1: Discount settings exist in database ──────────────────────
    console.log('\n1. Discount settings exist in database');
    {
      const db = getDatabase();
      for (const [key, expectedValue] of Object.entries(EXPECTED_DISCOUNT_SETTINGS)) {
        const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as any;
        assert(row !== undefined, `setting "${key}" exists`);
        if (row) {
          assertEqual(row.value, expectedValue, `setting "${key}" has value "${expectedValue}"`);
        }
      }
    }

    // ── Test 2: Order-level percentage discount ──────────────────────────
    console.log('\n2. PATCH /api/orders/:id/discount — percentage discount');
    {
      const unauthorized = await request(baseUrl, `/api/orders/${orderId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({ discount_type: 'percentage', discount_value: 10 }),
      });
      assertEqual(unauthorized.status, 403, 'missing Owner authorization is rejected');
      const unchanged = getDatabase()
        .prepare('SELECT total FROM orders WHERE id = ?')
        .get(orderId) as any;
      assertEqual(unchanged.total, 500, 'unauthorized request does not modify the order');

      const res = await request(baseUrl, `/api/orders/${orderId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'percentage',
          discount_value: 10,
          discount_reason: 'Happy hour',
          authorization: grant('order.discount.apply', orderId),
        }),
      });
      assertEqual(res.status, 200, 'returns 200');
      assertEqual(res.data.order.discount_type, 'percentage', 'discount_type is percentage');
      assertEqual(res.data.order.discount_value, 10, 'discount_value is 10');
      assertEqual(res.data.order.discount_amount, 50, 'discount_amount is 50 (10% of 500)');
      assertEqual(res.data.order.total, 450, 'total updated to 450');
    }

    // The install default is percentage-only. Enable flat discounts for
    // the legacy flat-discount behavior checks below.
    {
      const db = getDatabase();
      db.prepare('UPDATE settings SET value = ? WHERE key = ?').run('both', 'discount_mode');
      db.prepare('UPDATE settings SET value = ? WHERE key = ?').run('100', 'discount_max_amount');
    }

    // ── Test 3: Order-level amount discount ──────────────────────────────
    console.log('\n3. PATCH /api/orders/:id/discount — amount discount');
    {
      // Reset order to original state (clear previous discount)
      const db = getDatabase();
      db.prepare(
        'UPDATE orders SET discount_type = NULL, discount_value = 0, discount_amount = 0, total = 500 WHERE id = ?',
      ).run(orderId);

      const res = await request(baseUrl, `/api/orders/${orderId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'amount',
          discount_value: 75,
          authorization: grant('order.discount.apply', orderId),
        }),
      });
      assertEqual(res.status, 200, 'returns 200');
      assertEqual(res.data.order.discount_type, 'amount', 'discount_type is amount');
      assertEqual(res.data.order.discount_value, 75, 'discount_value is 75');
      assertEqual(res.data.order.discount_amount, 75, 'discount_amount is 75');
      assertEqual(res.data.order.total, 425, 'total updated to 425');
    }

    // ── Test 4: Invalid discount type ────────────────────────────────────
    console.log('\n4. PATCH /api/orders/:id/discount — invalid type');
    {
      const res = await request(baseUrl, `/api/orders/${orderId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'invalid',
          discount_value: 10,
          authorization: grant('order.discount.apply', orderId),
        }),
      });
      assertEqual(res.status, 400, 'returns 400');
      assertIncludes(res.data.error, 'discount_type', 'error mentions discount_type');
    }

    // ── Test 5: Negative discount value ──────────────────────────────────
    console.log('\n5. PATCH /api/orders/:id/discount — negative value');
    {
      const res = await request(baseUrl, `/api/orders/${orderId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'percentage',
          discount_value: -5,
          authorization: grant('order.discount.apply', orderId),
        }),
      });
      assertEqual(res.status, 400, 'returns 400');
      assertIncludes(res.data.error, 'non-negative', 'error mentions non-negative');
    }

    // ── Test 6: Percentage exceeds max ───────────────────────────────────
    console.log('\n6. PATCH /api/orders/:id/discount — percentage exceeds max');
    {
      const res = await request(baseUrl, `/api/orders/${orderId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'percentage',
          discount_value: 60,
          authorization: grant('order.discount.apply', orderId),
        }),
      });
      assertEqual(res.status, 400, 'returns 400');
      assertIncludes(res.data.error, 'maximum', 'error mentions maximum');
    }

    // ── Test 7: Amount exceeds max ───────────────────────────────────────
    console.log('\n7. PATCH /api/orders/:id/discount — amount exceeds max');
    {
      const res = await request(baseUrl, `/api/orders/${orderId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'amount',
          discount_value: 150,
          authorization: grant('order.discount.apply', orderId),
        }),
      });
      assertEqual(res.status, 400, 'returns 400');
      assertIncludes(res.data.error, 'maximum', 'error mentions maximum');
    }

    // ── Test 8: 404 for missing order ────────────────────────────────────
    console.log('\n8. PATCH /api/orders/:id/discount — 404 for missing order');
    {
      const res = await request(baseUrl, '/api/orders/99999/discount', {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'percentage',
          discount_value: 10,
          authorization: grant('order.discount.apply', '99999'),
        }),
      });
      assertEqual(res.status, 404, 'returns 404');
      assertIncludes(res.data.error, 'Order not found', 'error mentions Order not found');
    }

    // ── Test 9: Item-level amount discount ───────────────────────────────
    console.log('\n9. PATCH /api/orders/:id/items/:itemId/discount — amount discount');
    {
      const res = await request(baseUrl, `/api/orders/${orderId}/items/${itemId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'amount',
          discount_value: 25,
          authorization: grant('order.item.discount.apply', orderId),
        }),
      });
      assertEqual(res.status, 200, 'returns 200');
      assertEqual(res.data.item.discount_amount, 25, 'item discount_amount is 25');
    }

    // ── Test 10: Item-level percentage discount ──────────────────────────
    console.log('\n10. PATCH /api/orders/:id/items/:itemId/discount — percentage discount');
    {
      // Reset item to original state (clear previous discount)
      const db = getDatabase();
      db.prepare(
        'UPDATE order_items SET discount_amount = 0, subtotal = 500, total = 500 WHERE id = ?',
      ).run(itemId);

      const res = await request(baseUrl, `/api/orders/${orderId}/items/${itemId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'percentage',
          discount_value: 10,
          authorization: grant('order.item.discount.apply', orderId),
        }),
      });
      assertEqual(res.status, 200, 'returns 200');
      assertEqual(res.data.item.discount_amount, 50, 'item discount_amount is 50 (10% of 500)');
    }

    // ── Test 10.1: Free/Comp bypasses ordinary discount caps and floors the line ──
    console.log('\n10.1. Free/Comp applies an exact 100% item discount');
    {
      const invalid = await request(baseUrl, `/api/orders/${orderId}/items/${itemId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'percentage',
          discount_value: 99,
          free_comp: true,
          authorization: grant('order.item.discount.apply', orderId),
        }),
      });
      assertEqual(invalid.status, 400, 'Free/Comp rejects percentages other than 100');

      const comp = await request(baseUrl, `/api/orders/${orderId}/items/${itemId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'percentage',
          discount_value: 100,
          free_comp: true,
          discount_reason: 'Free/Comp',
          authorization: grant('order.item.discount.apply', orderId),
        }),
      });
      assertEqual(comp.status, 200, 'Free/Comp is accepted over the normal 25% cap');
      assertEqual(comp.data.item.discount_amount, 500, 'the full item subtotal is discounted');
      assertEqual(comp.data.item.subtotal, 0, 'the discounted item subtotal is zero');
      assertEqual(comp.data.item.total.toFixed(2), '0.00', 'the line total is exactly 0.00');
    }

    // ── Test 11: 404 for missing item ────────────────────────────────────
    console.log('\n11. PATCH /api/orders/:id/items/:itemId/discount — 404 for missing item');
    {
      const res = await request(baseUrl, `/api/orders/${orderId}/items/99999/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'amount',
          discount_value: 10,
          authorization: grant('order.item.discount.apply', orderId),
        }),
      });
      assertEqual(res.status, 404, 'returns 404');
      assertIncludes(res.data.error, 'Item not found', 'error mentions Item not found');
    }

    // ── Test 12: 404 for missing order on item discount ──────────────────
    console.log('\n12. PATCH /api/orders/:id/items/:itemId/discount — 404 for missing order');
    {
      const res = await request(baseUrl, '/api/orders/99999/items/1/discount', {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'amount',
          discount_value: 10,
          authorization: grant('order.item.discount.apply', '99999'),
        }),
      });
      assertEqual(res.status, 404, 'returns 404');
      assertIncludes(res.data.error, 'Order not found', 'error mentions Order not found');
    }

    // ── Test 13: Zero discount value removes discount ────────────────────
    console.log('\n13. PATCH /api/orders/:id/discount — zero value removes discount');
    {
      const res = await request(baseUrl, `/api/orders/${orderId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'percentage',
          discount_value: 0,
          authorization: grant('order.discount.apply', orderId),
        }),
      });
      assertEqual(res.status, 200, 'returns 200 (zero removes discount)');
    }

    // ── Test 14: Order & bill stay consistent across apply, change, and remove ──
    console.log('\n14. Order & bill consistency across apply, change, and remove');
    {
      const db = getDatabase();
      db.prepare('UPDATE settings SET value = ? WHERE key = ?').run('both', 'discount_mode');
      const ts = now();
      const orderRes = db
        .prepare(
          `INSERT INTO orders (order_number, type, status, subtotal, tax_amount, total, created_at, updated_at)
           VALUES ('ORD-DISC-SYNC', 'takeaway', 'pending', 500, 0, 500, ?, ?)`,
        )
        .run(ts, ts);
      const syncOrderId = Number(orderRes.lastInsertRowid);
      db.prepare(
        `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, subtotal, tax_amount, total, status, created_at, updated_at)
         VALUES (?, 'prod-disc', 'Test Item', 500, 1, 500, 0, 500, 'pending', ?, ?)`,
      ).run(syncOrderId, ts, ts);
      const billRes = db
        .prepare(
          `INSERT INTO bills (bill_number, order_id, subtotal, total, paid_amount, balance, payment_status, created_at, updated_at)
           VALUES ('INV-DISC-SYNC', ?, 500, 500, 0, 500, 'unpaid', ?, ?)`,
        )
        .run(syncOrderId, ts, ts);
      const syncBillId = Number(billRes.lastInsertRowid);

      // Apply 10% order discount
      const applyRes = await request(baseUrl, `/api/orders/${syncOrderId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'percentage',
          discount_value: 10,
          discount_reason: 'VIP',
          authorization: grant('order.discount.apply', String(syncOrderId)),
        }),
      });
      assertEqual(applyRes.status, 200, 'apply percentage discount returns 200');
      let orderRow = db.prepare('SELECT * FROM orders WHERE id = ?').get(syncOrderId) as any;
      let billRow = db.prepare('SELECT * FROM bills WHERE id = ?').get(syncBillId) as any;
      assertEqual(orderRow.discount_amount, 50, 'order discount_amount persisted as 50');
      assertEqual(orderRow.total, 450, 'order total persisted as 450');
      assertEqual(billRow.discount_amount, 50, 'bill discount_amount synced as 50');
      assertEqual(billRow.discount_type, 'percentage', 'bill discount_type synced');
      assertEqual(billRow.discount_value, 10, 'bill discount_value synced');
      assertEqual(billRow.total, 450, 'bill total synced as 450');
      assertEqual(billRow.balance, 450, 'bill balance synced as 450');

      // Change to flat amount discount
      const changeRes = await request(baseUrl, `/api/orders/${syncOrderId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'amount',
          discount_value: 80,
          discount_reason: 'Manager comp',
          authorization: grant('order.discount.apply', String(syncOrderId)),
        }),
      });
      assertEqual(changeRes.status, 200, 'change to flat discount returns 200');
      orderRow = db.prepare('SELECT * FROM orders WHERE id = ?').get(syncOrderId) as any;
      billRow = db.prepare('SELECT * FROM bills WHERE id = ?').get(syncBillId) as any;
      assertEqual(orderRow.discount_type, 'amount', 'order discount_type changed to amount');
      assertEqual(orderRow.discount_amount, 80, 'order discount_amount changed to 80');
      assertEqual(orderRow.total, 420, 'order total updated to 420');
      assertEqual(billRow.discount_type, 'amount', 'bill discount_type changed to amount');
      assertEqual(billRow.discount_amount, 80, 'bill discount_amount changed to 80');
      assertEqual(billRow.total, 420, 'bill total updated to 420');
      assertEqual(billRow.balance, 420, 'bill balance updated to 420');

      // Remove discount via bill endpoint even when discount_mode is 'none'
      db.prepare('UPDATE settings SET value = ? WHERE key = ?').run('none', 'discount_mode');
      const removeBillRes = await request(baseUrl, `/api/bills/${syncBillId}/applyDiscount`, {
        method: 'POST',
        body: JSON.stringify({
          type: 'amount',
          value: 0,
          reason: 'Removed',
          authorization: grant('bill.discount.apply', String(syncOrderId)),
        }),
      });
      assertEqual(
        removeBillRes.status,
        200,
        'bill discount removal succeeds even when discount_mode is none',
      );
      orderRow = db.prepare('SELECT * FROM orders WHERE id = ?').get(syncOrderId) as any;
      billRow = db.prepare('SELECT * FROM bills WHERE id = ?').get(syncBillId) as any;
      assertEqual(orderRow.discount_amount, 0, 'order discount_amount cleared to 0');
      assertEqual(orderRow.discount_type, null, 'order discount_type cleared to null');
      assertEqual(orderRow.discount_value, null, 'order discount_value cleared to null');
      assertEqual(orderRow.discount_reason, null, 'order discount_reason cleared to null');
      assertEqual(orderRow.total, 500, 'order total restored to 500');
      assertEqual(billRow.discount_amount, 0, 'bill discount_amount cleared to 0');
      assertEqual(billRow.discount_type, null, 'bill discount_type cleared to null');
      assertEqual(billRow.discount_value, null, 'bill discount_value cleared to null');
      assertEqual(billRow.discount_reason, null, 'bill discount_reason cleared to null');
      assertEqual(billRow.total, 500, 'bill total restored to 500');
      assertEqual(billRow.balance, 500, 'bill balance restored to 500');
      db.prepare('UPDATE settings SET value = ? WHERE key = ?').run('both', 'discount_mode');
    }

    // ── Test 15: Multi-item Free/Comp atomicity with single-use Owner grant ──
    console.log('\n15. Multi-item Free/Comp atomicity & free_comp_enabled guard');
    {
      const db = getDatabase();
      const ts = now();
      const orderRes = db
        .prepare(
          `INSERT INTO orders (order_number, type, status, subtotal, tax_amount, total, created_at, updated_at)
           VALUES ('ORD-DISC-COMP', 'takeaway', 'pending', 1000, 0, 1000, ?, ?)`,
        )
        .run(ts, ts);
      const compOrderId = Number(orderRes.lastInsertRowid);
      const item1Id = Number(
        db
          .prepare(
            `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, subtotal, tax_amount, total, status, created_at, updated_at)
             VALUES (?, 'prod-disc', 'Item 1', 500, 1, 500, 0, 500, 'pending', ?, ?)`,
          )
          .run(compOrderId, ts, ts).lastInsertRowid,
      );
      const item2Id = Number(
        db
          .prepare(
            `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, subtotal, tax_amount, total, status, created_at, updated_at)
             VALUES (?, 'prod-disc', 'Item 2', 500, 1, 500, 0, 500, 'pending', ?, ?)`,
          )
          .run(compOrderId, ts, ts).lastInsertRowid,
      );
      const compBillId = Number(
        db
          .prepare(
            `INSERT INTO bills (bill_number, order_id, subtotal, total, paid_amount, balance, payment_status, created_at, updated_at)
             VALUES ('INV-DISC-COMP', ?, 1000, 1000, 0, 1000, 'unpaid', ?, ?)`,
          )
          .run(compOrderId, ts, ts).lastInsertRowid,
      );

      // Disabled Free/Comp rejects cleanly without mutating DB
      db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(
        'free_comp_enabled',
        'false',
        now(),
      );
      const disabledGrant = grant('order.item.discount.apply', String(compOrderId));
      const disabledRes = await request(baseUrl, `/api/orders/${compOrderId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'percentage',
          discount_value: 100,
          free_comp: true,
          authorization: disabledGrant,
        }),
      });
      assertEqual(disabledRes.status, 403, 'disabled Free/Comp returns 403');
      assertEqual(disabledRes.data.code, 'FREE_COMP_DISABLED', 'returns FREE_COMP_DISABLED code');
      assertEqual(
        (db.prepare('SELECT total FROM orders WHERE id = ?').get(compOrderId) as any).total,
        1000,
        'disabled Free/Comp leaves order total untouched',
      );

      // Re-enable Free/Comp and apply atomically to both items with one single-use grant
      db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(
        'free_comp_enabled',
        'true',
        now(),
      );
      const compRes = await request(baseUrl, `/api/orders/${compOrderId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'percentage',
          discount_value: 100,
          free_comp: true,
          authorization: disabledGrant,
        }),
      });
      assertEqual(compRes.status, 200, 'multi-item Free/Comp succeeds with single-use grant');
      const itemsAfter = db
        .prepare(
          'SELECT id, subtotal, total, discount_amount FROM order_items WHERE id IN (?, ?) ORDER BY id',
        )
        .all(item1Id, item2Id) as any[];
      assertEqual(itemsAfter[0].total, 0, 'first item zeroed by atomic Free/Comp');
      assertEqual(itemsAfter[1].total, 0, 'second item zeroed by atomic Free/Comp');
      assertEqual(itemsAfter[0].discount_amount, 500, 'first item discount_amount recorded');
      assertEqual(itemsAfter[1].discount_amount, 500, 'second item discount_amount recorded');
      const compOrderAfter = db
        .prepare('SELECT total, subtotal, discount_amount, discount_type FROM orders WHERE id = ?')
        .get(compOrderId) as any;
      const compBillAfter = db
        .prepare('SELECT total, balance, discount_amount, discount_type FROM bills WHERE id = ?')
        .get(compBillId) as any;
      assertEqual(compOrderAfter.total, 0, 'order total zeroed');
      assertEqual(
        compOrderAfter.discount_type,
        null,
        'order-level discount_type cleared on Free/Comp',
      );
      assertEqual(compBillAfter.total, 0, 'bill total zeroed');
      assertEqual(compBillAfter.balance, 0, 'bill balance zeroed');

      // Reusing the consumed grant fails with 403
      const reuseRes = await request(baseUrl, `/api/orders/${compOrderId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'percentage',
          discount_value: 0,
          authorization: disabledGrant,
        }),
      });
      assertEqual(reuseRes.status, 403, 'consumed Free/Comp grant cannot be reused');
      assertEqual(
        reuseRes.data.code,
        'owner_authorization_invalid',
        'reused grant returns owner_authorization_invalid',
      );
    }

    // ── Test 16: Item discount removal restores item, order, and bill totals ──
    console.log('\n16. Item discount apply & remove keeps item, order, and bill consistent');
    {
      const db = getDatabase();
      const ts = now();
      const itemOrderId = Number(
        db
          .prepare(
            `INSERT INTO orders (order_number, type, status, subtotal, tax_amount, total, created_at, updated_at)
             VALUES ('ORD-ITEM-REM', 'takeaway', 'pending', 500, 0, 500, ?, ?)`,
          )
          .run(ts, ts).lastInsertRowid,
      );
      const targetItemId = Number(
        db
          .prepare(
            `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, subtotal, tax_amount, total, status, created_at, updated_at)
             VALUES (?, 'prod-disc', 'Test Item', 500, 1, 500, 0, 500, 'pending', ?, ?)`,
          )
          .run(itemOrderId, ts, ts).lastInsertRowid,
      );
      const targetBillId = Number(
        db
          .prepare(
            `INSERT INTO bills (bill_number, order_id, subtotal, total, paid_amount, balance, payment_status, created_at, updated_at)
             VALUES ('INV-ITEM-REM', ?, 500, 500, 0, 500, 'unpaid', ?, ?)`,
          )
          .run(itemOrderId, ts, ts).lastInsertRowid,
      );

      const applyItemRes = await request(
        baseUrl,
        `/api/orders/${itemOrderId}/items/${targetItemId}/discount`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            discount_type: 'percentage',
            discount_value: 20,
            authorization: grant('order.item.discount.apply', String(itemOrderId)),
          }),
        },
      );
      assertEqual(applyItemRes.status, 200, 'apply 20% item discount returns 200');
      assertEqual(
        (db.prepare('SELECT total FROM bills WHERE id = ?').get(targetBillId) as any).total,
        400,
        'bill total synced to 400 after item discount',
      );

      const removeItemRes = await request(
        baseUrl,
        `/api/orders/${itemOrderId}/items/${targetItemId}/discount`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            discount_type: 'percentage',
            discount_value: 0,
            authorization: grant('order.item.discount.apply', String(itemOrderId)),
          }),
        },
      );
      assertEqual(removeItemRes.status, 200, 'remove item discount with 0 returns 200');
      const restoredItem = db
        .prepare('SELECT discount_amount, subtotal, total FROM order_items WHERE id = ?')
        .get(targetItemId) as any;
      const restoredOrder = db
        .prepare('SELECT subtotal, total FROM orders WHERE id = ?')
        .get(itemOrderId) as any;
      const restoredBill = db
        .prepare('SELECT subtotal, total, balance FROM bills WHERE id = ?')
        .get(targetBillId) as any;
      assertEqual(restoredItem.discount_amount, 0, 'item discount_amount restored to 0');
      assertEqual(restoredItem.total, 500, 'item total restored to 500');
      assertEqual(restoredOrder.total, 500, 'order total restored to 500');
      assertEqual(restoredBill.total, 500, 'bill total restored to 500');
      assertEqual(restoredBill.balance, 500, 'bill balance restored to 500');
    }

    // ── Test 17: Failed discount transaction preserves grant for retry ──
    console.log('\n17. Failed discount rollback retains Owner PIN grant for one valid retry');
    {
      const db = getDatabase();
      const ts = now();
      const partialOrderId = Number(
        db
          .prepare(
            `INSERT INTO orders (order_number, type, status, subtotal, tax_amount, total, created_at, updated_at)
             VALUES ('ORD-PARTIAL-GRANT', 'takeaway', 'pending', 500, 0, 500, ?, ?)`,
          )
          .run(ts, ts).lastInsertRowid,
      );
      db.prepare(
        `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, subtotal, tax_amount, total, status, created_at, updated_at)
         VALUES (?, 'prod-disc', 'Test Item', 500, 1, 500, 0, 500, 'pending', ?, ?)`,
      ).run(partialOrderId, ts, ts);
      const partialBillId = Number(
        db
          .prepare(
            `INSERT INTO bills (bill_number, order_id, subtotal, total, paid_amount, balance, payment_status, created_at, updated_at)
             VALUES ('INV-PARTIAL-GRANT', ?, 500, 500, 450, 50, 'partial', ?, ?)`,
          )
          .run(partialOrderId, ts, ts).lastInsertRowid,
      );

      const retryGrant = grant('order.discount.apply', String(partialOrderId));
      const tooDeep = await request(baseUrl, `/api/orders/${partialOrderId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'percentage',
          discount_value: 20, // 400 < 450 collected
          authorization: retryGrant,
        }),
      });
      assertEqual(tooDeep.status, 409, 'discount below collected funds rejected with 409');
      assertEqual(
        (db.prepare('SELECT total FROM orders WHERE id = ?').get(partialOrderId) as any).total,
        500,
        'rolled-back discount leaves order total unchanged',
      );
      assertEqual(
        (db.prepare('SELECT total, balance FROM bills WHERE id = ?').get(partialBillId) as any)
          .total,
        500,
        'rolled-back discount leaves bill total unchanged',
      );

      // Same grant succeeds on valid retry (5% = 25 -> total 475 >= 450 collected)
      const validRetry = await request(baseUrl, `/api/orders/${partialOrderId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'percentage',
          discount_value: 5,
          authorization: retryGrant,
        }),
      });
      assertEqual(validRetry.status, 200, 'grant retained after rollback succeeds on valid retry');
      assertEqual(
        (db.prepare('SELECT total, balance FROM bills WHERE id = ?').get(partialBillId) as any)
          .balance,
        25,
        'bill balance updated to 25 after retry',
      );

      // Now consumed: second use is rejected
      const secondUse = await request(baseUrl, `/api/orders/${partialOrderId}/discount`, {
        method: 'PATCH',
        body: JSON.stringify({
          discount_type: 'percentage',
          discount_value: 0,
          authorization: retryGrant,
        }),
      });
      assertEqual(secondUse.status, 403, 'grant consumed after committed retry');
    }
  } finally {
    server.close();
    closeDatabase();
  }

  // Cleanup
  try {
    fs.rmSync(testDir, { recursive: true, force: true });
  } catch {}

  console.log('\n' + '='.repeat(50));
  console.log(`${passed}/${total} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Test runner error:', err);
  process.exit(1);
});
