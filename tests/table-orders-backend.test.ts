/**
 * Table orders backend integration tests:
 * - POST /api/orders validation for type='table' & table_staff_id
 * - Mandatory open-shift enforcement (409 cash_session_required)
 * - Snapshot immutability across table staff rename/deactivation
 * - Hydration across POST/GET orders, bills, KDS (including category-restricted projection)
 * - Filtering (?type=table&table_staff_id=...), FTS/UDF search by table_staff_name, board types
 * - Order-type report (/api/reports/order-types), /api/reports/summary, and cash report extras
 * - Idempotent replay after staff deactivation & shift close
 * - Order edit / item add preservation of table_staff columns
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-table-orders-backend-'));

const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  }
  return originalLoad.apply(this, arguments as unknown as [string, unknown, boolean]);
};

const { initDatabase, getDatabase, closeDatabase, now, projectKdsOrder } = require('../main/db');
const { registerRoutes } = require('../main/routes/index');
const { buildActiveOrdersSnapshot } = require('../main/services/kds');
const { computeCashReportExtras } = require('../main/services/cash-report-extras');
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

async function main() {
  console.log('Table Orders Backend Integration Tests');
  console.log('=======================================================');
  resetCounters();

  initDatabase();
  const db = getDatabase();
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES ('country', 'EG', ?)
     ON CONFLICT(key) DO UPDATE SET value='EG', updated_at=excluded.updated_at`,
  ).run(now());

  const owner = seedOwnerUser(db);
  seedCategory(db, 'cat-juice', 'Juices');
  seedProduct(db, 'prod-mango', 'cat-juice', 'Mango Juice', 50);
  seedProduct(db, 'prod-guav', 'cat-juice', 'Guava Juice', 40);

  const app = createApp({});
  registerRoutes(app);
  const { baseUrl, server } = await startServer(app);

  try {
    // 1. Seed two table staff members (ASCII + Arabic) and one inactive
    const staffA = await api(baseUrl, '/api/table-staff', {
      method: 'POST',
      headers: owner.authHeader,
      body: { name: 'Hassan Ali' },
    });
    assertEqualOrThrow(staffA.status, 201, 'created active ASCII table staff');
    const staffAId = staffA.data.tableStaffMember.id as string;

    const staffB = await api(baseUrl, '/api/table-staff', {
      method: 'POST',
      headers: owner.authHeader,
      body: { name: 'مصطفى حسن' },
    });
    assertEqualOrThrow(staffB.status, 201, 'created active Arabic table staff');
    const staffBId = staffB.data.tableStaffMember.id as string;

    const staffInactive = await api(baseUrl, '/api/table-staff', {
      method: 'POST',
      headers: owner.authHeader,
      body: { name: 'Inactive Runner' },
    });
    const staffInactiveId = staffInactive.data.tableStaffMember.id as string;
    await api(baseUrl, `/api/table-staff/${staffInactiveId}/deactivate`, {
      method: 'POST',
      headers: owner.authHeader,
    });

    // 2. Without an open shift, creating a valid type='table' order fails with 409 cash_session_required
    const noShiftRes = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        type: 'table',
        table_staff_id: staffAId,
        items: [{ product_id: 'prod-mango', quantity: 1 }],
      },
    });
    assertEqualOrThrow(noShiftRes.status, 409, 'table order without open shift is rejected (409)');
    assertEqualOrThrow(
      noShiftRes.data.display_code,
      'cash_session_required',
      'no-shift table order emits cash_session_required display_code',
    );
    assertEqualOrThrow(
      noShiftRes.data.code,
      'cash_session_required',
      'no-shift table order emits cash_session_required code',
    );

    // Open a shift
    const openShift = await api(baseUrl, '/api/cash-sessions/open', {
      method: 'POST',
      headers: owner.authHeader,
      body: { opening_float_cents: 10000 },
    });
    assertEqualOrThrow(openShift.status, 200, 'opening shift succeeds');
    const shiftId = openShift.data.id as number;

    // 3. Validation failures
    const missingStaff = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        type: 'table',
        items: [{ product_id: 'prod-mango', quantity: 1 }],
      },
    });
    assertEqualOrThrow(missingStaff.status, 400, 'missing table_staff_id rejected (400)');
    assertEqualOrThrow(
      missingStaff.data.display_code,
      'table_staff_required',
      'missing table_staff_id emits table_staff_required display_code',
    );
    assertEqualOrThrow(
      missingStaff.data.code,
      'table_staff_required',
      'missing table_staff_id emits table_staff_required code',
    );

    const unknownStaff = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        type: 'table',
        table_staff_id: 'non-existent-id',
        items: [{ product_id: 'prod-mango', quantity: 1 }],
      },
    });
    assertEqualOrThrow(unknownStaff.status, 400, 'unknown table_staff_id rejected (400)');
    assertEqualOrThrow(
      unknownStaff.data.display_code,
      'invalid_table_staff',
      'unknown table_staff_id emits invalid_table_staff display_code',
    );

    const inactiveStaff = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        type: 'table',
        table_staff_id: staffInactiveId,
        items: [{ product_id: 'prod-mango', quantity: 1 }],
      },
    });
    assertEqualOrThrow(inactiveStaff.status, 400, 'inactive table_staff_id rejected (400)');
    assertEqualOrThrow(
      inactiveStaff.data.display_code,
      'invalid_table_staff',
      'inactive table_staff_id emits invalid_table_staff display_code',
    );

    const takeawayWithStaff = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        type: 'takeaway',
        table_staff_id: staffAId,
        items: [{ product_id: 'prod-mango', quantity: 1 }],
      },
    });
    assertEqualOrThrow(
      takeawayWithStaff.status,
      400,
      'passing table_staff_id on takeaway rejected (400)',
    );
    assertEqualOrThrow(
      takeawayWithStaff.data.display_code,
      'invalid_table_staff',
      'takeaway with table_staff_id emits invalid_table_staff',
    );

    const deliveryWithStaff = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        type: 'delivery',
        table_staff_id: staffAId,
        delivery_address: '12 Nile St',
        delivery_phone: '+201001234567',
        items: [{ product_id: 'prod-mango', quantity: 1 }],
      },
    });
    assertEqualOrThrow(
      deliveryWithStaff.status,
      400,
      'passing table_staff_id on delivery rejected (400)',
    );
    assertEqualOrThrow(
      deliveryWithStaff.data.display_code,
      'invalid_table_staff',
      'delivery with table_staff_id emits invalid_table_staff',
    );

    // 4. Create valid table orders (no floor-plan table_id required) + one takeaway control order
    const idemKeyA = 'table-order-idem-a';
    const orderABody = {
      type: 'table',
      table_staff_id: staffAId,
      items: [{ product_id: 'prod-mango', quantity: 2 }],
    };
    const createOrderA = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: { ...owner.authHeader, 'Idempotency-Key': idemKeyA },
      body: orderABody,
    });
    assertEqualOrThrow(createOrderA.status, 201, 'table order A created without table_id (201)');
    assertEqualOrThrow(createOrderA.data.order.type, 'table', 'order A has type=table');
    assertEqualOrThrow(
      createOrderA.data.order.table_id,
      null,
      'order A does not require a floor table_id',
    );
    assertEqualOrThrow(
      createOrderA.data.order.table_staff_id,
      staffAId,
      'order A returns table_staff_id',
    );
    assertEqualOrThrow(
      createOrderA.data.order.table_staff_name,
      'Hassan Ali',
      'order A returns table_staff_name snapshot',
    );
    const orderAId = createOrderA.data.order.id as number;

    const createOrderB = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        type: 'table',
        table_staff_id: staffBId,
        items: [{ product_id: 'prod-guav', quantity: 1 }],
      },
    });
    assertEqualOrThrow(createOrderB.status, 201, 'table order B created (201)');
    assertEqualOrThrow(
      createOrderB.data.order.table_staff_name,
      'مصطفى حسن',
      'order B stores Arabic table_staff_name snapshot',
    );

    const createTakeaway = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        type: 'takeaway',
        items: [{ product_id: 'prod-mango', quantity: 1 }],
      },
    });
    assertEqualOrThrow(createTakeaway.status, 201, 'control takeaway order created (201)');
    assertEqualOrThrow(
      createTakeaway.data.order.table_staff_id,
      null,
      'takeaway order persists table_staff_id=null',
    );
    assertEqualOrThrow(
      createTakeaway.data.order.table_staff_name,
      null,
      'takeaway order persists table_staff_name=null',
    );

    // 5. Hydration on GET /api/orders/:id, bills, and KDS (unrestricted & category-restricted)
    const getOrderA = await api(baseUrl, `/api/orders/${orderAId}`, {
      headers: owner.authHeader,
    });
    assertEqualOrThrow(getOrderA.status, 200, 'GET /api/orders/:id succeeds');
    assertEqualOrThrow(getOrderA.data.order.type, 'table', 'GET /:id returns type=table');
    assertEqualOrThrow(
      getOrderA.data.order.table_staff_id,
      staffAId,
      'GET /:id returns table_staff_id',
    );
    assertEqualOrThrow(
      getOrderA.data.order.table_staff_name,
      'Hassan Ali',
      'GET /:id returns table_staff_name',
    );

    // Add item to table order and verify table_staff metadata is preserved
    const addItemsRes = await api(baseUrl, `/api/orders/${orderAId}/items`, {
      method: 'POST',
      headers: owner.authHeader,
      body: { items: [{ product_id: 'prod-guav', quantity: 1 }] },
    });
    assertEqualOrThrow(addItemsRes.status, 200, 'adding items to table order succeeds');
    assertEqualOrThrow(
      addItemsRes.data.order.table_staff_id,
      staffAId,
      'table_staff_id preserved after adding items',
    );
    assertEqualOrThrow(
      addItemsRes.data.order.table_staff_name,
      'Hassan Ali',
      'table_staff_name preserved after adding items',
    );

    // KDS snapshot & restricted KDS projection
    const kdsPayload = JSON.parse(buildActiveOrdersSnapshot([], [], false)) as {
      orders: Array<{
        id: number;
        type: string;
        table_staff_id?: string;
        table_staff_name?: string;
      }>;
    };
    const kdsOrderA = kdsPayload.orders.find((o) => Number(o.id) === Number(orderAId));
    assertOrThrow(Boolean(kdsOrderA), 'KDS snapshot includes table order A');
    assertEqualOrThrow(kdsOrderA?.type, 'table', 'KDS order A has type=table');
    assertEqualOrThrow(
      kdsOrderA?.table_staff_name,
      'Hassan Ali',
      'KDS order A has table_staff_name',
    );

    const restrictedKdsOrder = projectKdsOrder(kdsOrderA, true);
    assertEqualOrThrow(
      restrictedKdsOrder.table_staff_id,
      staffAId,
      'restricted KDS projection keeps table_staff_id',
    );
    assertEqualOrThrow(
      restrictedKdsOrder.table_staff_name,
      'Hassan Ali',
      'restricted KDS projection keeps table_staff_name',
    );

    // Generate bill and pay order A -> verify bill hydration and cash report extras
    const billRes = await api(baseUrl, '/api/bills/generate', {
      method: 'POST',
      headers: owner.authHeader,
      body: { order_id: orderAId },
    });
    assertEqualOrThrow(billRes.status, 201, 'bill generated for table order A');
    assertEqualOrThrow(
      billRes.data.bill.order.table_staff_id,
      staffAId,
      'bill hydration includes table_staff_id',
    );
    assertEqualOrThrow(
      billRes.data.bill.order.table_staff_name,
      'Hassan Ali',
      'bill hydration includes table_staff_name',
    );

    const payRes = await api(baseUrl, `/api/bills/${billRes.data.bill.id}/payment`, {
      method: 'POST',
      headers: owner.authHeader,
      body: { method: 'cash', amount: billRes.data.bill.total },
    });
    assertEqualOrThrow(payRes.status, 200, 'paying table order bill succeeds');

    // 6. Filtering (?type=table&table_staff_id=...), search (ASCII FTS & Arabic UDF), board_status
    const filterByTypeAndStaff = await api(
      baseUrl,
      `/api/orders?type=table&table_staff_id=${encodeURIComponent(staffAId)}`,
      { headers: owner.authHeader },
    );
    assertEqualOrThrow(
      filterByTypeAndStaff.status,
      200,
      'filter by type=table&table_staff_id succeeds',
    );
    assertEqualOrThrow(
      filterByTypeAndStaff.data.orders.length,
      1,
      'filter by type=table&table_staff_id returns exactly 1 order',
    );
    assertEqualOrThrow(
      filterByTypeAndStaff.data.orders[0].id,
      orderAId,
      'filtered order matches order A',
    );

    const searchAscii = await api(baseUrl, `/api/orders?search=${encodeURIComponent('Hassan')}`, {
      headers: owner.authHeader,
    });
    assertEqualOrThrow(searchAscii.status, 200, 'ASCII search by table_staff_name succeeds');
    assertEqualOrThrow(
      searchAscii.data.orders.length,
      1,
      'ASCII search matches table order by table_staff_name',
    );
    assertEqualOrThrow(searchAscii.data.orders[0].id, orderAId, 'ASCII search returned order A');

    const searchArabic = await api(baseUrl, `/api/orders?search=${encodeURIComponent('مصطفى')}`, {
      headers: owner.authHeader,
    });
    assertEqualOrThrow(searchArabic.status, 200, 'Arabic search by table_staff_name succeeds');
    assertEqualOrThrow(
      searchArabic.data.orders.length,
      1,
      'Arabic search matches table order by table_staff_name',
    );
    assertEqualOrThrow(
      searchArabic.data.orders[0].table_staff_id,
      staffBId,
      'Arabic search returned order B',
    );

    const boardTypeQuery = await api(baseUrl, '/api/orders?board_status=pending&type=table', {
      headers: owner.authHeader,
    });
    assertEqualOrThrow(
      boardTypeQuery.status,
      200,
      'board_status with type=table is accepted by parseBoardOrderTypes',
    );

    // 7. Reports: /api/reports/order-types, /api/reports/summary, and computeCashReportExtras
    const orderTypesReport = await api(baseUrl, '/api/reports/order-types', {
      headers: owner.authHeader,
    });
    assertEqualOrThrow(orderTypesReport.status, 200, 'GET /api/reports/order-types succeeds');
    const tableReportRow = (
      orderTypesReport.data.orderTypes as Array<{ type: string; orders: number; total: number }>
    ).find((r) => r.type === 'table');
    assertOrThrow(Boolean(tableReportRow), 'order-types report includes type=table row');
    assertEqualOrThrow(tableReportRow?.orders, 2, 'order-types report counts both table orders');
    assertEqualOrThrow(
      tableReportRow?.total,
      180,
      'order-types report sums table order totals accurately (140 + 40)',
    );

    const summaryReport = await api(baseUrl, '/api/reports/summary', {
      headers: owner.authHeader,
    });
    assertEqualOrThrow(summaryReport.status, 200, 'GET /api/reports/summary succeeds');
    const summaryTableRow = (
      summaryReport.data.summary.ordersByType as Array<{ type: string; orders: number }>
    ).find((r) => r.type === 'table');
    assertEqualOrThrow(
      summaryTableRow?.orders,
      2,
      'summary ordersByType includes both table orders',
    );

    const extras = computeCashReportExtras(db, '2000-01-01 00:00:00', '2099-01-01 00:00:00');
    const extrasTableRow = extras.salesByOrderType.find(
      (r: { type: string }) => r.type === 'table',
    );
    assertOrThrow(Boolean(extrasTableRow), 'cash report extras includes paid table orders');
    assertEqualOrThrow(extrasTableRow?.count, 1, 'cash report extras counts 1 paid table order');

    // 8. Rename and deactivate staffA -> historical table_staff_name remains immutable
    await api(baseUrl, `/api/table-staff/${staffAId}`, {
      method: 'PUT',
      headers: owner.authHeader,
      body: { name: 'Hassan Renamed' },
    });
    await api(baseUrl, `/api/table-staff/${staffAId}/deactivate`, {
      method: 'POST',
      headers: owner.authHeader,
    });
    const orderAAfterRename = await api(baseUrl, `/api/orders/${orderAId}`, {
      headers: owner.authHeader,
    });
    assertEqualOrThrow(
      orderAAfterRename.data.order.table_staff_name,
      'Hassan Ali',
      'historical orders.table_staff_name is immutable after rename and deactivation',
    );

    // Close shift -> idempotent replay of order A still returns 200
    const closeShift = await api(baseUrl, `/api/cash-sessions/${shiftId}/close`, {
      method: 'POST',
      headers: owner.authHeader,
      body: { counted_cash_cents: 10000 },
    });
    assertEqualOrThrow(closeShift.status, 200, 'closing shift succeeds');

    const replayOrderA = await api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: { ...owner.authHeader, 'Idempotency-Key': idemKeyA },
      body: orderABody,
    });
    assertEqualOrThrow(
      replayOrderA.status,
      200,
      'idempotent replay succeeds even after staff deactivation and shift close',
    );
    assertEqualOrThrow(replayOrderA.data.order.id, orderAId, 'replay returns original order A');
    assertEqualOrThrow(
      replayOrderA.data.order.table_staff_name,
      'Hassan Ali',
      'replay preserves original table_staff_name',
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
