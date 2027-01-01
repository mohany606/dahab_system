/**
 * Table Staff Reporting backend tests:
 * - GET /api/reports/table-staff per-staff order_count, total_amount, paid_amount, unpaid_amount, cancelled_count
 * - Exact reconciliation between /api/reports/table-staff totals and /api/reports/order-types (type='table')
 * - Cancelled table orders excluded from order_count & total_amount, tracked in cancelled_count
 * - GET /api/reports/table-staff/:staffId/orders returns only that staff member's hydrated orders with items, addons, bills
 * - Deactivated and renamed table staff remain visible in historical reports with their original snapshot names
 * - Date range validation & RBAC (reports.view)
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-table-staff-reports-'));

const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  }
  return originalLoad.apply(this, arguments as unknown as [string, unknown, boolean]);
};

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { initDatabase, getDatabase, closeDatabase, now } = require('../main/db');
const { getJWTSecret } = require('../main/routes/auth');
const { registerRoutes } = require('../main/routes/index');
const {
  createApp,
  startServer,
  seedOwnerUser,
  seedCategory,
  seedProduct,
  api,
  assertEqualOrThrow,
  assertOrThrow,
  getResults,
  resetCounters,
} = require('./helpers/test-setup');

function seedUser(db: any, id: string, role: string) {
  const email = `${id}@test.local`;
  db.prepare(
    `INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(id, id, email, bcrypt.hashSync('testpass123', 4), role, now(), now());
  return {
    Authorization: `Bearer ${jwt.sign({ userId: id, email, role }, getJWTSecret(), { expiresIn: '1h' })}`,
  };
}

async function main() {
  console.log('Table Staff Reporting Backend Tests');
  console.log('=======================================================');
  resetCounters();

  initDatabase();
  const db = getDatabase();
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES ('country', 'EG', ?)
     ON CONFLICT(key) DO UPDATE SET value='EG', updated_at=excluded.updated_at`,
  ).run(now());

  const owner = seedOwnerUser(db);
  const cashier = seedUser(db, 'rep-cashier', 'cashier');
  seedCategory(db, 'cat-drinks', 'Drinks');
  seedProduct(db, 'p-mango', 'cat-drinks', 'Mango', 60);
  seedProduct(db, 'p-berry', 'cat-drinks', 'Berry', 45);

  const app = createApp({});
  registerRoutes(app);
  const { baseUrl, server } = await startServer(app);

  try {
    // Open shift
    const shiftRes = await api(baseUrl, '/api/cash-sessions/open', {
      method: 'POST',
      headers: owner.authHeader,
      body: { opening_float_cents: 0 },
    });
    assertEqualOrThrow(shiftRes.status, 200, 'opened shift');

    // Create two table staff members
    const s1 = await api(baseUrl, '/api/table-staff', {
      method: 'POST',
      headers: owner.authHeader,
      body: { name: 'Karim' },
    });
    const staff1Id = s1.data.tableStaffMember.id as string;

    const s2 = await api(baseUrl, '/api/table-staff', {
      method: 'POST',
      headers: owner.authHeader,
      body: { name: 'عمر' },
    });
    const staff2Id = s2.data.tableStaffMember.id as string;

    // Karim delivers 2 paid orders (120 + 45 = 165) and 1 cancelled order (60)
    const o1 = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        type: 'table',
        table_staff_id: staff1Id,
        items: [{ product_id: 'p-mango', quantity: 2 }],
      },
    });
    assertEqualOrThrow(o1.status, 201, 'created Karim order 1 (120)');
    const b1 = await api(baseUrl, '/api/bills/generate', {
      method: 'POST',
      headers: owner.authHeader,
      body: { order_id: o1.data.order.id },
    });
    await api(baseUrl, `/api/bills/${b1.data.bill.id}/payment`, {
      method: 'POST',
      headers: owner.authHeader,
      body: { method: 'cash', amount: b1.data.bill.total },
    });

    const o2 = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        type: 'table',
        table_staff_id: staff1Id,
        items: [{ product_id: 'p-berry', quantity: 1 }],
      },
    });
    assertEqualOrThrow(o2.status, 201, 'created Karim order 2 (45)');
    const b2 = await api(baseUrl, '/api/bills/generate', {
      method: 'POST',
      headers: owner.authHeader,
      body: { order_id: o2.data.order.id },
    });
    await api(baseUrl, `/api/bills/${b2.data.bill.id}/payment`, {
      method: 'POST',
      headers: owner.authHeader,
      body: { method: 'card', amount: b2.data.bill.total },
    });

    const o3 = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        type: 'table',
        table_staff_id: staff1Id,
        items: [{ product_id: 'p-mango', quantity: 1 }],
      },
    });
    assertEqualOrThrow(o3.status, 201, 'created Karim order 3 to cancel (60)');
    db.prepare("UPDATE orders SET status = 'cancelled', cancelled_at = ? WHERE id = ?").run(
      now(),
      o3.data.order.id,
    );

    // Omar delivers 1 unpaid order (90)
    const o4 = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        type: 'table',
        table_staff_id: staff2Id,
        items: [{ product_id: 'p-berry', quantity: 2 }],
      },
    });
    assertEqualOrThrow(o4.status, 201, 'created Omar order 1 (90)');

    // Control takeaway order (should NOT appear in table-staff report)
    const oTakeaway = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        type: 'takeaway',
        items: [{ product_id: 'p-mango', quantity: 3 }],
      },
    });
    assertEqualOrThrow(oTakeaway.status, 201, 'created control takeaway order');

    // Rename & deactivate Omar — historical report must still show Omar with original snapshot name
    await api(baseUrl, `/api/table-staff/${staff2Id}`, {
      method: 'PUT',
      headers: owner.authHeader,
      body: { name: 'عمر (سابق)' },
    });
    await api(baseUrl, `/api/table-staff/${staff2Id}/deactivate`, {
      method: 'POST',
      headers: owner.authHeader,
    });

    // RBAC: cashier without reports.view gets 403
    const forbidden = await api(baseUrl, '/api/reports/table-staff', {
      headers: cashier,
    });
    assertEqualOrThrow(forbidden.status, 403, 'cashier without reports.view gets 403');

    // Invalid date range gets 400
    const badDate = await api(baseUrl, '/api/reports/table-staff?start_date=not-a-date', {
      headers: owner.authHeader,
    });
    assertEqualOrThrow(badDate.status, 400, 'invalid start_date returns 400');

    // 1. Fetch /api/reports/table-staff and reconcile against /api/reports/order-types
    const reportRes = await api(baseUrl, '/api/reports/table-staff', {
      headers: owner.authHeader,
    });
    assertEqualOrThrow(reportRes.status, 200, 'GET /api/reports/table-staff returns 200');
    assertEqualOrThrow(reportRes.data.staff.length, 2, 'report returns both table staff members');

    const karimRow = reportRes.data.staff.find(
      (r: { table_staff_id: string }) => r.table_staff_id === staff1Id,
    );
    const omarRow = reportRes.data.staff.find(
      (r: { table_staff_id: string }) => r.table_staff_id === staff2Id,
    );

    assertOrThrow(Boolean(karimRow), 'Karim row present');
    assertEqualOrThrow(karimRow.table_staff_name, 'Karim', 'Karim name matches');
    assertEqualOrThrow(karimRow.is_active, true, 'Karim is active');
    assertEqualOrThrow(karimRow.order_count, 2, 'Karim has 2 non-cancelled orders');
    assertEqualOrThrow(karimRow.total_amount, 165, 'Karim total_amount sums to 165');
    assertEqualOrThrow(karimRow.paid_amount, 165, 'Karim paid_amount is 165');
    assertEqualOrThrow(karimRow.unpaid_amount, 0, 'Karim unpaid_amount is 0');
    assertEqualOrThrow(karimRow.cancelled_count, 1, 'Karim cancelled_count is 1');

    assertOrThrow(Boolean(omarRow), 'deactivated Omar row remains visible in historical report');
    assertEqualOrThrow(
      omarRow.table_staff_name,
      'عمر',
      'deactivated Omar preserves original order snapshot name',
    );
    assertEqualOrThrow(omarRow.is_active, false, 'Omar is_active is false');
    assertEqualOrThrow(omarRow.order_count, 1, 'Omar has 1 non-cancelled order');
    assertEqualOrThrow(omarRow.total_amount, 90, 'Omar total_amount is 90');
    assertEqualOrThrow(omarRow.paid_amount, 0, 'Omar paid_amount is 0');
    assertEqualOrThrow(omarRow.unpaid_amount, 90, 'Omar unpaid_amount is 90');
    assertEqualOrThrow(omarRow.cancelled_count, 0, 'Omar cancelled_count is 0');

    // Totals & reconciliation with GET /api/reports/order-types
    assertEqualOrThrow(reportRes.data.totals.order_count, 3, 'totals order_count is 3');
    assertEqualOrThrow(reportRes.data.totals.total_amount, 255, 'totals total_amount is 255');
    assertEqualOrThrow(reportRes.data.totals.paid_amount, 165, 'totals paid_amount is 165');
    assertEqualOrThrow(reportRes.data.totals.cancelled_count, 1, 'totals cancelled_count is 1');

    const orderTypesRes = await api(baseUrl, '/api/reports/order-types', {
      headers: owner.authHeader,
    });
    const tableTypeRow = (
      orderTypesRes.data.orderTypes as Array<{ type: string; orders: number; total: number }>
    ).find((r) => r.type === 'table');
    assertEqualOrThrow(
      reportRes.data.totals.order_count,
      tableTypeRow?.orders,
      'table-staff totals order_count reconciles exactly with /api/reports/order-types',
    );
    assertEqualOrThrow(
      reportRes.data.totals.total_amount,
      tableTypeRow?.total,
      'table-staff totals total_amount reconciles exactly with /api/reports/order-types',
    );

    // 2. Drill-down: GET /api/reports/table-staff/:staffId/orders
    const karimOrdersRes = await api(baseUrl, `/api/reports/table-staff/${staff1Id}/orders`, {
      headers: owner.authHeader,
    });
    assertEqualOrThrow(
      karimOrdersRes.status,
      200,
      'GET /api/reports/table-staff/:id/orders returns 200',
    );
    assertEqualOrThrow(
      karimOrdersRes.data.orders.length,
      3,
      'Karim drill-down returns all 3 of Karim orders (including cancelled) and none of Omar or takeaway',
    );
    assertOrThrow(
      karimOrdersRes.data.orders.every(
        (o: { table_staff_id: string }) => o.table_staff_id === staff1Id,
      ),
      'every returned drill-down order belongs exclusively to Karim',
    );
    const hydratedO1 = karimOrdersRes.data.orders.find(
      (o: { id: number }) => o.id === o1.data.order.id,
    );
    assertOrThrow(Boolean(hydratedO1), 'order 1 present in drill-down');
    assertEqualOrThrow(hydratedO1.items.length, 1, 'drill-down order includes hydrated items');
    assertEqualOrThrow(hydratedO1.items[0].product_name, 'Mango', 'item product_name hydrated');
    assertEqualOrThrow(hydratedO1.items[0].quantity, 2, 'item quantity hydrated');
    assertEqualOrThrow(
      hydratedO1.bill.bill_number,
      b1.data.bill.bill_number,
      'drill-down order includes bill_number',
    );
    assertEqualOrThrow(
      hydratedO1.bill.payment_status,
      'paid',
      'drill-down bill payment_status is paid',
    );
    assertEqualOrThrow(
      hydratedO1.bill.payment_details[0].method,
      'cash',
      'drill-down bill payment_details includes payment method',
    );

    const omarOrdersRes = await api(baseUrl, `/api/reports/table-staff/${staff2Id}/orders`, {
      headers: owner.authHeader,
    });
    assertEqualOrThrow(omarOrdersRes.status, 200, 'deactivated staff drill-down returns 200');
    assertEqualOrThrow(omarOrdersRes.data.orders.length, 1, 'Omar drill-down has 1 order');
    assertEqualOrThrow(
      omarOrdersRes.data.staffMember.name,
      'عمر',
      'deactivated staff drill-down preserves snapshot name',
    );
    assertEqualOrThrow(
      omarOrdersRes.data.staffMember.is_active,
      false,
      'deactivated staff drill-down flags is_active=false',
    );
  } finally {
    server.close();
    closeDatabase();
    fs.rmSync(testDir, { recursive: true, force: true });
  }

  const { passed, failed } = getResults();
  console.log(`${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Test suite failed:', err);
  try {
    closeDatabase();
  } catch {}
  fs.rmSync(testDir, { recursive: true, force: true });
  process.exit(1);
});
