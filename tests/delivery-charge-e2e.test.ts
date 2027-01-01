const { openTestShift } = require('./helpers/open-test-shift');
// Per-order cashier delivery fee: validation, tax preview & authoritative totals,
// unpaid bill sync, receipts, balances, refunds, day-close, and daily-sales aggregation.

const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');

import { test } from 'node:test';
import assert from 'node:assert/strict';

let testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-delivery-charge-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  }
  return originalLoad.apply(this, arguments as any);
};

const {
  initTestDb,
  createApp,
  startServer,
  api,
  seedOwnerUser,
  seedManagerUser,
  seedCategory,
  seedProduct,
  installAndActivateTestTaxPack,
  closeDatabase,
} = require('./helpers/test-setup');
const dualRatePackData = require('./fixtures/synthetic-dual-rate-pack.json');
const testTaxPack = {
  ...dualRatePackData,
  id: 'test-in-pack',
  country: 'IN',
  currency: 'INR',
  publisher: 'FreeOpenSourcePOS',
};
const { orderRoutes } = require('../main/routes/orders');
const { billRoutes } = require('../main/routes/bills');
const { refundRoutes } = require('../main/routes/refunds');
const { printerRoutes } = require('../main/routes/printers');
const {
  cashClosureRoutes,
  computeDayAggregates,
  expectedCashFromAggregates,
} = require('../main/routes/cash-closures');
const { calculateTaxPreview } = require('../main/services/tax');
const { buildDailySalesExportDataset } = require('../main/services/daily-sales-export');
const { CUSTOM_CHARGES_SETTING_KEY } = require('../main/services/charges');
const { createOwnerPinAuthorization } = require('../main/services/owner-pin-authorization');

function buildApp(): any {
  const app = createApp({
    '/api/orders': orderRoutes,
    '/api/bills': billRoutes,
    '/api/refunds': refundRoutes,
    '/api/printers': printerRoutes,
    '/api/cash-closures': cashClosureRoutes,
  });
  app.post('/api/tax/preview', (req: any, res: any) => {
    void calculateTaxPreview(req, res);
  });
  return app;
}

function freshTestDb(): any {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-delivery-charge-'));
  return initTestDb();
}

function seedBaseFixtures(db: any, withTaxes = true) {
  const owner = seedOwnerUser(db);
  const manager = seedManagerUser(db);
  if (withTaxes) {
    installAndActivateTestTaxPack(db, testTaxPack);
  } else {
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('currency', 'USD')").run();
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('country', 'US')").run();
    db.prepare(
      "INSERT OR REPLACE INTO settings (key, value) VALUES ('taxes_enabled', 'false')",
    ).run();
  }
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('timezone', 'UTC')").run();
  db.prepare(
    "INSERT OR REPLACE INTO settings (key, value) VALUES ('business_day_start_time', '00:00')",
  ).run();
  db.prepare(
    `INSERT OR REPLACE INTO printers (id, name, connection_type, ip_address, port, paper_width, is_default)
     VALUES ('printer-del', 'Main Printer', 'network', '127.0.0.1', 9100, 80, 1)`,
  ).run();
  db.prepare(
    `INSERT OR REPLACE INTO customers (id, name, phone, address, is_active)
     VALUES ('cust-del-1', 'Layla Hassan', '+15551234567', '42 Nile Street', 1)`,
  ).run();
  seedCategory(db, 'cat-1', 'Food');
  seedProduct(
    db,
    'prod-1',
    'cat-1',
    'Burger',
    100,
    withTaxes ? { tax_category_id: 'standard', tax_behavior: 'exclusive' } : undefined,
  );
  return { owner, manager };
}

test('delivery_charge validation: rejects negative, non-numeric, excess precision, and overflow amounts', async () => {
  const db = freshTestDb();
  const { owner } = seedBaseFixtures(db, true);
  await openTestShift(owner.authHeader);
  const { baseUrl, server } = await startServer(buildApp());
  try {
    const baseDelivery = {
      type: 'delivery',
      customer_id: 'cust-del-1',
      items: [{ product_id: 'prod-1', quantity: 1 }],
    };

    for (const badCharge of [-5, 'abc', 12.345, 1e16]) {
      const orderRes = await api(baseUrl, '/api/orders', {
        method: 'POST',
        headers: owner.authHeader,
        body: { ...baseDelivery, delivery_charge: badCharge },
      });
      assert.equal(orderRes.status, 400, `POST /orders rejects delivery_charge=${badCharge}`);

      const previewRes = await api(baseUrl, '/api/tax/preview', {
        method: 'POST',
        headers: owner.authHeader,
        body: {
          order_type: 'delivery',
          delivery_charge: badCharge,
          items: [{ product_id: 'prod-1', quantity: 1 }],
        },
      });
      assert.equal(
        previewRes.status,
        400,
        `POST /tax/preview rejects delivery_charge=${badCharge}`,
      );
    }

    const zeroOrder = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: owner.authHeader,
      body: { ...baseDelivery, delivery_charge: 0 },
    });
    assert.equal(zeroOrder.status, 201, 'delivery order accepts delivery_charge=0');
  } finally {
    server.close();
    closeDatabase();
  }
});

test('delivery_charge totals, tax preview parity, unpaid bill sync, receipt, balance, and refund reconciliation', async () => {
  const db = freshTestDb();
  const { owner, manager } = seedBaseFixtures(db, true);
  // Merchant-configured packaging + custom surcharge for delivery alongside per-order delivery_charge.
  const customCharges = [
    {
      id: 'packaging_charge',
      name: 'Packaging',
      type: 'fixed',
      value: 5,
      calculation_basis: 'gross',
      order_types: ['delivery'],
      is_optional: false,
      is_default_active: true,
      is_active: true,
    },
    {
      id: 'charge-container',
      name: 'Thermal Bag',
      type: 'fixed',
      value: 2.5,
      calculation_basis: 'gross',
      order_types: ['delivery'],
      is_optional: false,
      is_default_active: true,
      is_active: true,
    },
  ];
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
    CUSTOM_CHARGES_SETTING_KEY,
    JSON.stringify(customCharges),
  );

  await openTestShift(owner.authHeader);
  const { baseUrl, server } = await startServer(buildApp());
  try {
    // 1. Tax preview with discount + 5% exclusive tax + configured charges + per-order delivery_charge.
    // Subtotal = 100, discount 10% = 10 -> discounted = 90, tax 5% on 90 = 4.50,
    // delivery = 15.50, packaging = 5.00, custom = 2.50 -> exact total = 117.50.
    const previewRes = await api(baseUrl, '/api/tax/preview', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        order_type: 'delivery',
        customer_id: 'cust-del-1',
        delivery_charge: 15.5,
        discount_type: 'percentage',
        discount_value: 10,
        items: [{ product_id: 'prod-1', quantity: 1 }],
      },
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.data.summary.delivery_charge, 15.5);
    assert.equal(previewRes.data.summary.packaging_charge, 5);
    assert.equal(previewRes.data.summary.tax_amount, 4.5);
    assert.equal(
      previewRes.data.summary.total,
      117.5,
      'preview includes delivery_charge exactly once',
    );

    // 2. Create delivery order -> persisted on orders.delivery_charge, included once.
    // Undiscounted total: 100 + 5 tax + 15.50 delivery + 5 packaging + 2.50 custom = 128.00.
    const createRes = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        type: 'delivery',
        customer_id: 'cust-del-1',
        delivery_charge: 15.5,
        items: [{ product_id: 'prod-1', quantity: 1 }],
      },
    });
    assert.equal(createRes.status, 201);
    const orderId = createRes.data.order.id;
    assert.equal(createRes.data.order.delivery_charge, 15.5);
    assert.equal(createRes.data.order.total, 128);

    // 3. Generate unpaid bill -> bills.delivery_charge synced, balance matches total.
    const billRes = await api(baseUrl, '/api/bills/generate', {
      method: 'POST',
      headers: owner.authHeader,
      body: { order_id: orderId },
    });
    assert.equal(billRes.status, 201);
    const billId = billRes.data.bill.id;
    assert.equal(billRes.data.bill.delivery_charge, 15.5);
    assert.equal(billRes.data.bill.total, 128);
    assert.equal(billRes.data.bill.balance, 128);

    // 4. Add another item -> unpaid bill syncs cleanly preserving delivery_charge once.
    // Subtotal = 200, tax = 10, delivery = 15.5, packaging = 5, custom = 2.5 -> 233.00.
    const addItemRes = await api(baseUrl, `/api/orders/${orderId}/items`, {
      method: 'POST',
      headers: owner.authHeader,
      body: { items: [{ product_id: 'prod-1', quantity: 1 }] },
    });
    assert.equal(addItemRes.status, 200);
    const billAfterAdd = await api(baseUrl, `/api/bills/${billId}`, { headers: owner.authHeader });
    assert.equal(billAfterAdd.data.bill.delivery_charge, 15.5);
    assert.equal(billAfterAdd.data.bill.total, 233);
    assert.equal(billAfterAdd.data.bill.balance, 233);

    // 5. Partial payment (100) then 10% order discount -> unpaid/partial bill reconciles.
    // Subtotal = 200, discount = 20 -> discounted = 180, tax = 9, delivery = 15.5, packaging = 5, custom = 2.5 -> 212.00.
    const partialPayRes = await api(baseUrl, `/api/bills/${billId}/payments`, {
      method: 'POST',
      headers: owner.authHeader,
      body: { payments: [{ method: 'cash', amount: 100 }] },
    });
    assert.equal(partialPayRes.status, 200);
    assert.equal(partialPayRes.data.bill.balance, 133);

    const discountAuth = createOwnerPinAuthorization(
      {
        userId: owner.userId,
        sessionId: 'owner-test-session',
        operation: 'order.discount.apply',
        orderId: String(orderId),
      },
      owner.userId,
    ).token;
    const discountRes = await api(baseUrl, `/api/orders/${orderId}/discount`, {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        discount_type: 'percentage',
        discount_value: 10,
        discount_reason: 'Promo',
        authorization: discountAuth,
      },
    });
    assert.equal(discountRes.status, 200);
    assert.equal(discountRes.data.order.total, 212);

    const billAfterDiscount = await api(baseUrl, `/api/bills/${billId}`, {
      headers: owner.authHeader,
    });
    assert.equal(billAfterDiscount.data.bill.delivery_charge, 15.5);
    assert.equal(billAfterDiscount.data.bill.total, 212);
    assert.equal(billAfterDiscount.data.bill.balance, 112);

    // 6. Settle remaining balance (112) -> paid bill reconciles.
    const settleRes = await api(baseUrl, `/api/bills/${billId}/payments`, {
      method: 'POST',
      headers: owner.authHeader,
      body: { payments: [{ method: 'cash', amount: 112 }] },
    });
    assert.equal(settleRes.status, 200);
    assert.equal(settleRes.data.bill.payment_status, 'paid');
    assert.equal(settleRes.data.bill.balance, 0);
    assert.equal(settleRes.data.bill.paid_amount, 212);

    // 7. Receipt preview prints Delivery Charge and total.
    const receiptRes = await api(baseUrl, '/api/printers/print-bill', {
      method: 'POST',
      headers: owner.authHeader,
      body: { billId, preview: true },
    });
    assert.equal(receiptRes.status, 200);
    const receiptText = String(receiptRes.data.text || '').replace(/\s+/g, ' ');
    assert.ok(receiptText.includes('15.50'), 'receipt prints delivery charge amount');
    assert.ok(receiptText.includes('212.00'), 'receipt prints reconciled total');

    // 8. Full refund up to bill total (including delivery_charge) succeeds; over-refund fails.
    const overRefund = await api(baseUrl, '/api/refunds', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        bill_id: billId,
        amount: 213,
        method: 'cash',
        reason: 'Too much',
        approver_id: manager.userId,
        override_pin: '1234',
      },
    });
    assert.equal(overRefund.status, 400, 'refund exceeding bill total is refused');

    const fullRefund = await api(baseUrl, '/api/refunds', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        bill_id: billId,
        amount: 212,
        method: 'cash',
        reason: 'Customer cancelled delivery',
        approver_id: manager.userId,
        override_pin: '1234',
      },
    });
    assert.equal(fullRefund.status, 201, 'full refund including delivery_charge succeeds');
  } finally {
    server.close();
    closeDatabase();
  }
});

test('delivery_charge day-close and daily-sales report aggregate paid bills accurately by business date', async () => {
  const db = freshTestDb();
  const { owner, manager } = seedBaseFixtures(db, false);
  db.prepare(
    "INSERT OR REPLACE INTO settings (key, value) VALUES ('taxes_enabled', 'false')",
  ).run();
  db.prepare(
    "INSERT OR REPLACE INTO settings (key, value) VALUES ('timezone', 'America/New_York')",
  ).run();
  db.prepare(
    "INSERT OR REPLACE INTO settings (key, value) VALUES ('business_day_start_time', '04:00')",
  ).run();

  await openTestShift(owner.authHeader);
  const { baseUrl, server } = await startServer(buildApp());
  try {
    // Helper to create a delivery order + bill and optionally mark it paid at a specific UTC timestamp.
    const makeDeliveryBill = async (deliveryCharge: number, paidAtUtc: string | null) => {
      const ord = await api(baseUrl, '/api/orders', {
        method: 'POST',
        headers: owner.authHeader,
        body: {
          type: 'delivery',
          customer_id: 'cust-del-1',
          delivery_charge: deliveryCharge,
          items: [{ product_id: 'prod-1', quantity: 1 }],
        },
      });
      assert.equal(ord.status, 201);
      const bill = await api(baseUrl, '/api/bills/generate', {
        method: 'POST',
        headers: owner.authHeader,
        body: { order_id: ord.data.order.id },
      });
      assert.equal(bill.status, 201);
      const billId = bill.data.bill.id;
      const total = bill.data.bill.total;
      if (paidAtUtc) {
        const pay = await api(baseUrl, `/api/bills/${billId}/payments`, {
          method: 'POST',
          headers: owner.authHeader,
          body: { payments: [{ method: 'cash', amount: total }] },
        });
        assert.equal(pay.status, 200);
        // Pin paid_at and created_at to test exact business-date attribution (America/New_York, day start 04:00).
        const billRow = db
          .prepare('SELECT payment_details FROM bills WHERE id = ?')
          .get(billId) as any;
        const details = JSON.parse(billRow.payment_details || '[]').map((line: any) => ({
          ...line,
          timestamp: paidAtUtc,
        }));
        db.prepare(
          'UPDATE bills SET paid_at = ?, created_at = ?, payment_details = ? WHERE id = ?',
        ).run(paidAtUtc, paidAtUtc, JSON.stringify(details), billId);
      }
      return { orderId: ord.data.order.id, billId, total };
    };

    // Business date 2026-07-10 in America/New_York (EDT = UTC-4), day_start 04:00:
    // Window is 2026-07-10 08:00:00 UTC .. 2026-07-11 08:00:00 UTC.
    // Bill A: paid at 2026-07-11 06:30:00 UTC (= 02:30 EDT on Jul 11 -> belongs to business date 2026-07-10!).
    const billDay1 = await makeDeliveryBill(12.5, '2026-07-11 06:30:00');
    // Bill B: paid at 2026-07-11 09:00:00 UTC (= 05:00 EDT on Jul 11 -> belongs to business date 2026-07-11!).
    const billDay2 = await makeDeliveryBill(20, '2026-07-11 09:00:00');
    // Bill C: unpaid delivery order (delivery_charge = 99) -> MUST NOT appear in daily-sales paid totals.
    await makeDeliveryBill(99, null);

    // Refund $12.50 on Day 1 to verify day-close net reconciliation.
    const refundRes = await api(baseUrl, '/api/refunds', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        bill_id: billDay1.billId,
        amount: 12.5,
        method: 'cash',
        reason: 'Fee waived',
        approver_id: manager.userId,
        override_pin: '1234',
      },
    });
    assert.equal(refundRes.status, 201);
    db.prepare('UPDATE refunds SET created_at = ? WHERE bill_id = ?').run(
      '2026-07-11 06:45:00',
      billDay1.billId,
    );

    const dataset = buildDailySalesExportDataset({ from: '2026-07-10', to: '2026-07-11' }, db);
    const day1 = dataset.daily.find((d: any) => d.business_date === '2026-07-10');
    const day2 = dataset.daily.find((d: any) => d.business_date === '2026-07-11');
    assert.ok(day1 && day2, 'both business dates present in daily sales export');
    assert.equal(
      day1.delivery_charge_total,
      12.5,
      'Day 1 delivery_charge_total includes late-night paid bill only',
    );
    assert.equal(day1.gross_collected, 112.5, 'Day 1 gross_collected includes delivery_charge');
    assert.equal(day1.net_collected, 100, 'Day 1 net_collected subtracts refund');
    assert.equal(
      day2.delivery_charge_total,
      20,
      'Day 2 delivery_charge_total includes Day 2 paid bill only',
    );
    assert.equal(day2.gross_collected, 120, 'Day 2 gross_collected includes delivery_charge');
    assert.equal(
      dataset.summary.delivery_charge_total,
      32.5,
      'summary delivery_charge_total sums paid bills and excludes unpaid bill',
    );

    // Day-close aggregates reconcile gross, refunds, net, and expected cash with delivery_charge.
    const aggDay1 = computeDayAggregates(db, '2026-07-10');
    assert.equal(aggDay1.grossCollectedCents, 11250, 'day-close Day 1 gross includes delivery fee');
    assert.equal(aggDay1.refundedCents, 1250, 'day-close Day 1 refunds match');
    assert.equal(aggDay1.netCollectedCents, 10000, 'day-close Day 1 net reconciles');
    assert.equal(
      expectedCashFromAggregates(aggDay1),
      10000,
      'day-close Day 1 expected cash reconciles',
    );

    const aggDay2 = computeDayAggregates(db, '2026-07-11');
    assert.equal(aggDay2.grossCollectedCents, 12000, 'day-close Day 2 gross includes delivery fee');
    assert.equal(aggDay2.netCollectedCents, 12000, 'day-close Day 2 net reconciles');
  } finally {
    server.close();
    closeDatabase();
  }
});
