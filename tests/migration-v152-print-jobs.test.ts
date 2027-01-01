/**
 * Migration 152 is additive: an upgrade from v151 keeps existing rows, adds print_jobs
 * with durable destination and payload snapshots, and re-running is a no-op.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/migration-v152-print-jobs.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');

const activeTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-migration-v152-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return {
      app: {
        isPackaged: true,
        getPath: () => activeTestDir,
        getVersion: () => 'test',
      },
    };
  return originalLoad.apply(this, arguments as any);
};

const {
  initDatabase,
  getDatabase,
  getCurrentSchemaVersion,
  MIGRATIONS,
  closeDatabase,
} = require('../main/db');
const { assertOrThrow, assertEqualOrThrow, seedOwnerUser } = require('./helpers/test-setup');

const tableExists = (db: any, name: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

function main() {
  const original = MIGRATIONS.slice();
  assertOrThrow(
    original.some((m: any) => m.version === 152),
    'migration 152 is registered',
  );
  const latest = original[original.length - 1].version;

  MIGRATIONS.length = 0;
  MIGRATIONS.push(...original.filter((m: any) => m.version <= 151));
  initDatabase();
  const db = getDatabase();
  assertEqualOrThrow(getCurrentSchemaVersion(), 151, 'store starts at v151');
  assertOrThrow(!tableExists(db, 'print_jobs'), 'table absent before');
  const owner = seedOwnerUser(db);
  db.prepare(
    `INSERT INTO orders (order_number, user_id, type, status, subtotal, tax_amount, total, created_at, updated_at)
     VALUES ('LEGACY-1', ?, 'takeaway', 'completed', 10, 0, 10, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
  ).run(owner.userId);
  db.prepare(
    'INSERT INTO bills(bill_number,order_id,subtotal,total,paid_amount,balance,payment_status,payment_details) VALUES(\'LEGACY-BILL\',?,10,10,10,0,\'paid\',\'[{"method":"cash","amount":10}]\')',
  ).run(db.prepare("SELECT id FROM orders WHERE order_number='LEGACY-1'").get().id);
  db.prepare(
    "INSERT INTO printers(id,name,connection_type,is_default) VALUES('legacy-printer','Legacy queue','usb',1)",
  ).run();
  db.prepare(
    "INSERT INTO kitchen_stations(id,name,printer_id,category_ids,is_active) VALUES('legacy-station','Legacy kitchen','legacy-printer','[]',1)",
  ).run();

  MIGRATIONS.length = 0;
  MIGRATIONS.push(...original);
  const tables = ['orders', 'bills', 'printers', 'kitchen_stations'];
  const snapshot = () => tables.map((table) => db.prepare('SELECT * FROM ' + table).all());
  const before = snapshot();
  for (const migration of MIGRATIONS) {
    if (migration.version <= getCurrentSchemaVersion()) continue;
    db.transaction(() => {
      migration.up();
      db.pragma('user_version = ' + migration.version);
    })();
  }
  assertEqualOrThrow(getCurrentSchemaVersion(), latest, 'upgrade reaches latest schema');
  assertOrThrow(tableExists(db, 'print_jobs'), 'durable queue exists after upgrade');
  assertEqualOrThrow(
    JSON.stringify(snapshot()),
    JSON.stringify(before),
    'existing orders, payments, printers and station settings are unchanged',
  );
  assertEqualOrThrow(
    db.prepare('SELECT count(*) n FROM print_jobs').get().n,
    0,
    'upgrade never prints historical orders',
  );
  const scope = db.prepare('SELECT id FROM print_business_scope').get().id;
  original.find((m) => m.version === 152).up();
  assertEqualOrThrow(
    db.prepare('SELECT id FROM print_business_scope').get().id,
    scope,
    'migration is idempotent and preserves tenant scope',
  );
  assertEqualOrThrow(
    db.pragma('integrity_check', { simple: true }),
    'ok',
    'upgraded database passes integrity check',
  );
  closeDatabase();
  console.log('Print job migration: 9/9 passed, 0 failed');
}
try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  closeDatabase();
  Module._load = originalLoad;
}
