/**
 * Database Migration 151, shared `table` order-type contract, and `/api/table-staff` CRUD/authz tests.
 * Run: npm run test:table-staff-db-and-api
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');

let activeUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-table-staff-fresh-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return {
      app: {
        isPackaged: true,
        getPath: () => activeUserDataDir,
        getVersion: () => '3.17.5',
      },
    };
  }
  return originalLoad.apply(this, arguments as any);
};

process.env.JWT_SECRET = 'test-secret-table-staff-db-and-api';

const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const jwt = require('jsonwebtoken');
const {
  createApp,
  startServer,
  api,
  assertEqualOrThrow,
  assertOrThrow,
  getResults,
  resetCounters,
} = require('./helpers/test-setup');
const { initDatabase, getDatabase, closeDatabase, now } = require('../main/db');
const { tableStaffSchema } = require('../main/db-extra-migrations');
const { getJWTSecret } = require('../main/routes/auth');
const { registerRoutes } = require('../main/routes/index');
const { VALID_ORDER_TYPES, ON_PAYMENT_ORDER_TYPES, isOrderType } = require('../shared/order-types');
const { VALID_CHARGE_ORDER_TYPES } = require('../shared/charges');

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
  resetCounters();
  console.log('Table Staff DB (Migration 151) & API Tests');
  console.log('='.repeat(55));

  // 1. Shared order-type & charges contracts include 'table'
  assertOrThrow(
    VALID_ORDER_TYPES.includes('table'),
    "VALID_ORDER_TYPES includes first-class 'table' order type",
  );
  assertOrThrow(
    ON_PAYMENT_ORDER_TYPES.includes('table'),
    "ON_PAYMENT_ORDER_TYPES includes 'table'",
  );
  assertEqualOrThrow(isOrderType('table'), true, "isOrderType('table') returns true");
  assertEqualOrThrow(isOrderType('invalid_type'), false, 'isOrderType rejects unknown types');
  assertOrThrow(
    VALID_CHARGE_ORDER_TYPES.includes('table'),
    "VALID_CHARGE_ORDER_TYPES includes 'table'",
  );

  // 2. Fresh database initialization reaches schema v151 with table_staff, orders columns, and indexes
  initDatabase();
  const db = getDatabase();
  const schemaVersion = Number(db.pragma('user_version', { simple: true }));
  assertEqualOrThrow(schemaVersion, 151, 'fresh database reaches schema_version 151');

  const tableStaffCols = (
    db.prepare('PRAGMA table_info(table_staff)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  for (const col of ['id', 'name', 'phone', 'is_active', 'created_at', 'updated_at']) {
    assertOrThrow(tableStaffCols.includes(col), `table_staff table has column ${col}`);
  }

  const orderCols = (db.prepare('PRAGMA table_info(orders)').all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
  assertOrThrow(orderCols.includes('table_staff_id'), 'orders table has column table_staff_id');
  assertOrThrow(orderCols.includes('table_staff_name'), 'orders table has column table_staff_name');

  const indexes = (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{
      name: string;
    }>
  ).map((r) => r.name);
  assertOrThrow(
    indexes.includes('idx_orders_table_staff_created'),
    'idx_orders_table_staff_created index exists',
  );
  assertOrThrow(
    indexes.includes('idx_table_staff_active_name'),
    'idx_table_staff_active_name index exists',
  );

  // Verify idempotent re-run of Migration 151 helper and SQLite integrity/FK checks
  tableStaffSchema(db);
  const integrity = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
  assertEqualOrThrow(integrity[0]?.integrity_check, 'ok', 'fresh DB passes integrity_check');
  const fkViolations = db.pragma('foreign_key_check') as unknown[];
  assertEqualOrThrow(fkViolations.length, 0, 'fresh DB passes foreign_key_check');

  // Verify upgraded database path from a simulated v150 database without table_staff / order columns
  const upgradeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-table-staff-upgrade-'));
  try {
    const legacyDbPath = path.join(upgradeDir, 'legacy.db');
    const legacyDb = new Database(legacyDbPath);
    legacyDb.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_number TEXT UNIQUE NOT NULL,
        type TEXT DEFAULT 'takeaway',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO orders (order_number, type) VALUES ('ORD-LEGACY-1', 'takeaway');
    `);
    tableStaffSchema(legacyDb);
    tableStaffSchema(legacyDb); // idempotency check
    const upgradedOrderCols = (
      legacyDb.prepare('PRAGMA table_info(orders)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    assertOrThrow(
      upgradedOrderCols.includes('table_staff_id') &&
        upgradedOrderCols.includes('table_staff_name'),
      'Migration 151 upgrades pre-v151 orders table idempotently',
    );
    legacyDb
      .prepare(
        `INSERT INTO table_staff (id, name, phone, is_active, created_at, updated_at)
         VALUES ('ts-upg-1', 'Ahmed', NULL, 1, '2026-12-30 00:00:00', '2026-12-30 00:00:00')`,
      )
      .run();
    legacyDb
      .prepare(
        `INSERT INTO orders (order_number, type, table_staff_id, table_staff_name)
         VALUES ('ORD-TBL-1', 'table', 'ts-upg-1', 'Ahmed')`,
      )
      .run();
    const legacyIntegrity = legacyDb.pragma('integrity_check') as Array<{
      integrity_check: string;
    }>;
    assertEqualOrThrow(
      legacyIntegrity[0]?.integrity_check,
      'ok',
      'upgraded DB passes integrity_check after inserting table order',
    );
    const legacyFk = legacyDb.pragma('foreign_key_check') as unknown[];
    assertEqualOrThrow(
      legacyFk.length,
      0,
      'upgraded DB passes foreign_key_check after inserting table order',
    );
    legacyDb.close();
  } finally {
    fs.rmSync(upgradeDir, { recursive: true, force: true });
  }

  // 3. API CRUD, validation, duplicate checks, soft deactivate/reactivate, and RBAC
  const ownerAuth = seedUser(db, 'ts-owner', 'owner');
  const managerAuth = seedUser(db, 'ts-manager', 'manager');
  const cashierAuth = seedUser(db, 'ts-cashier', 'cashier');
  const chefAuth = seedUser(db, 'ts-chef', 'chef');

  const app = createApp({});
  registerRoutes(app);
  const { baseUrl, server } = await startServer(app);

  try {
    // Empty initial list
    const initialList = await api(baseUrl, '/api/table-staff', { headers: cashierAuth });
    assertEqualOrThrow(initialList.status, 200, 'cashier can list table staff (200)');
    assertEqualOrThrow(initialList.data.tableStaff.length, 0, 'initial tableStaff list is empty');

    // Chef cannot list or mutate
    const chefList = await api(baseUrl, '/api/table-staff', { headers: chefAuth });
    assertEqualOrThrow(
      chefList.status,
      403,
      'chef without POS/staff/report read cannot list (403)',
    );

    // Cashier cannot create
    const cashierCreate = await api(baseUrl, '/api/table-staff', {
      method: 'POST',
      headers: cashierAuth,
      body: { name: 'Unauthorized Runner' },
    });
    assertEqualOrThrow(cashierCreate.status, 403, 'cashier cannot create table staff (403)');

    // Validation: empty name rejected
    const emptyName = await api(baseUrl, '/api/table-staff', {
      method: 'POST',
      headers: ownerAuth,
      body: { name: '   ' },
    });
    assertEqualOrThrow(emptyName.status, 400, 'blank name is rejected (400)');

    // Owner creates table staff member
    const created1 = await api(baseUrl, '/api/table-staff', {
      method: 'POST',
      headers: ownerAuth,
      body: { name: '  Ahmed   Ali  ', phone: '01012345678' },
    });
    assertEqualOrThrow(created1.status, 201, 'owner creates table staff member (201)');
    const member1 = created1.data.tableStaffMember;
    assertEqualOrThrow(member1.name, 'Ahmed Ali', 'name whitespace is normalized');
    assertEqualOrThrow(member1.phone, '01012345678', 'optional phone is stored');
    assertEqualOrThrow(member1.is_active, 1, 'new table staff member starts active');

    // Manager creates another table staff member (Arabic name, no phone)
    const created2 = await api(baseUrl, '/api/table-staff', {
      method: 'POST',
      headers: managerAuth,
      body: { name: 'كريم' },
    });
    assertEqualOrThrow(
      created2.status,
      201,
      'manager creates Arabic-named table staff member (201)',
    );
    const member2 = created2.data.tableStaffMember;
    assertEqualOrThrow(member2.phone, null, 'omitted phone stores null');

    // Duplicate active name rejected (case-insensitive)
    const dupCreate = await api(baseUrl, '/api/table-staff', {
      method: 'POST',
      headers: ownerAuth,
      body: { name: 'ahmed ali' },
    });
    assertEqualOrThrow(dupCreate.status, 409, 'case-insensitive duplicate active name returns 409');

    // Update name and phone
    const updated1 = await api(baseUrl, `/api/table-staff/${member1.id}`, {
      method: 'PUT',
      headers: managerAuth,
      body: { name: 'Ahmed Hassan', phone: '' },
    });
    assertEqualOrThrow(updated1.status, 200, 'manager updates table staff member (200)');
    assertEqualOrThrow(updated1.data.tableStaffMember.name, 'Ahmed Hassan', 'name updated');
    assertEqualOrThrow(updated1.data.tableStaffMember.phone, null, 'empty phone clears to null');

    // Duplicate rename conflict
    const dupUpdate = await api(baseUrl, `/api/table-staff/${member1.id}`, {
      method: 'PUT',
      headers: ownerAuth,
      body: { name: 'كريم' },
    });
    assertEqualOrThrow(dupUpdate.status, 409, 'renaming to another active name returns 409');

    // Cashier cannot edit or deactivate
    const cashierEdit = await api(baseUrl, `/api/table-staff/${member1.id}`, {
      method: 'PUT',
      headers: cashierAuth,
      body: { name: 'Blocked' },
    });
    assertEqualOrThrow(cashierEdit.status, 403, 'cashier cannot update table staff (403)');
    const cashierDeact = await api(baseUrl, `/api/table-staff/${member1.id}/deactivate`, {
      method: 'POST',
      headers: cashierAuth,
    });
    assertEqualOrThrow(cashierDeact.status, 403, 'cashier cannot deactivate table staff (403)');

    // Soft deactivate & active filtering
    const deactivated = await api(baseUrl, `/api/table-staff/${member1.id}/deactivate`, {
      method: 'POST',
      headers: ownerAuth,
    });
    assertEqualOrThrow(deactivated.status, 200, 'owner deactivates table staff member (200)');
    assertEqualOrThrow(deactivated.data.tableStaffMember.is_active, 0, 'is_active is 0');

    const activeOnly = await api(baseUrl, '/api/table-staff?active=true', { headers: cashierAuth });
    assertEqualOrThrow(activeOnly.status, 200, 'cashier lists active=true table staff (200)');
    assertEqualOrThrow(activeOnly.data.tableStaff.length, 1, 'only 1 active table staff returned');
    assertEqualOrThrow(
      activeOnly.data.tableStaff[0].id,
      member2.id,
      'remaining active member matches',
    );

    const inactiveOnly = await api(baseUrl, '/api/table-staff?active=false', {
      headers: ownerAuth,
    });
    assertEqualOrThrow(inactiveOnly.data.tableStaff.length, 1, '1 inactive table staff returned');
    assertEqualOrThrow(inactiveOnly.data.tableStaff[0].id, member1.id, 'inactive member matches');

    // Reactivate
    const reactivated = await api(baseUrl, `/api/table-staff/${member1.id}/reactivate`, {
      method: 'POST',
      headers: managerAuth,
    });
    assertEqualOrThrow(reactivated.status, 200, 'manager reactivates table staff member (200)');
    assertEqualOrThrow(reactivated.data.tableStaffMember.is_active, 1, 'is_active restored to 1');

    // Verify audit rows recorded
    const auditActions = (
      db
        .prepare("SELECT action FROM audit_log WHERE action LIKE 'table_staff.%' ORDER BY id ASC")
        .all() as Array<{ action: string }>
    ).map((r) => r.action);
    assertOrThrow(
      auditActions.includes('table_staff.created'),
      'audit recorded table_staff.created',
    );
    assertOrThrow(
      auditActions.includes('table_staff.updated'),
      'audit recorded table_staff.updated',
    );
    assertOrThrow(
      auditActions.includes('table_staff.archived'),
      'audit recorded table_staff.archived',
    );
    assertOrThrow(
      auditActions.includes('table_staff.restored'),
      'audit recorded table_staff.restored',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    fs.rmSync(activeUserDataDir, { recursive: true, force: true });
  }

  const results = getResults();
  console.log(`${results.passed} passed, ${results.failed} failed`);
  if (results.failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Test suite failed:', err);
  process.exit(1);
});
