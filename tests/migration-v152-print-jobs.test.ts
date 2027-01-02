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

let activeTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-migration-v152-'));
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
const {
  assertOrThrow,
  assertEqualOrThrow,
  seedOwnerUser,
  seedManagerUser,
  seedCategory,
  seedProduct,
  seedCustomer,
} = require('./helpers/test-setup');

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
  let db = getDatabase();
  assertEqualOrThrow(getCurrentSchemaVersion(), 151, 'store starts at v151');
  assertOrThrow(!tableExists(db, 'print_jobs'), 'table absent before');
  const owner = seedOwnerUser(db);
  seedManagerUser(db);
  seedCategory(db, 'legacy-category', 'Legacy category');
  seedProduct(db, 'legacy-product', 'legacy-category', 'Legacy product', 10, {
    track_inventory: true,
    stock_quantity: 7,
  });
  seedCustomer(db, 'legacy-customer', 'Legacy customer', '01000000000');
  db.prepare(
    'INSERT INTO cash_sessions(opened_by,opened_at,opening_float_cents) VALUES(?,CURRENT_TIMESTAMP,5000)',
  ).run(owner.userId);
  db.prepare(
    "INSERT INTO inventory_movements(product_id,quantity_delta,movement_type,actor_user_id,stock_after) VALUES('legacy-product',7,'adjustment',?,7)",
  ).run(owner.userId);
  db.prepare(
    `INSERT INTO orders (order_number, user_id, type, status, subtotal, tax_amount, total, created_at, updated_at)
     VALUES ('LEGACY-1', ?, 'takeaway', 'completed', 10, 0, 10, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
  ).run(owner.userId);
  db.prepare(
    `INSERT INTO order_items(order_id,product_id,product_name,unit_price,quantity,subtotal,total,status)
     VALUES(?,'legacy-product','Legacy product',10,1,10,10,'served')`,
  ).run(db.prepare("SELECT id FROM orders WHERE order_number='LEGACY-1'").get().id);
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
  const tables = [
    'orders',
    'order_items',
    'bills',
    'printers',
    'kitchen_stations',
    'users',
    'customers',
    'products',
    'categories',
    'cash_sessions',
    'inventory_movements',
    'payment_methods',
  ];
  const snapshot = () => tables.map((table) => db.prepare('SELECT * FROM ' + table).all());
  const before = snapshot();
  const originalFile = db.name;
  closeDatabase();
  activeTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-migration-v152-copy-'));
  fs.copyFileSync(originalFile, path.join(activeTestDir, path.basename(originalFile)));
  initDatabase();
  db = getDatabase();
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
  assertEqualOrThrow(db.pragma('foreign_key_check').length, 0, 'upgraded foreign keys are valid');
  closeDatabase();
  initDatabase();
  db = getDatabase();
  assertEqualOrThrow(getCurrentSchemaVersion(), 152, 'already migrated store reopens');
  assertEqualOrThrow(
    JSON.stringify(snapshot()),
    JSON.stringify(before),
    'reopen preserves business rows',
  );
  assertEqualOrThrow(
    db.prepare('SELECT count(*) n FROM print_jobs').get().n,
    0,
    'reopen does not backfill history',
  );
  closeDatabase();
  activeTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-migration-v152-fresh-'));
  initDatabase();
  assertEqualOrThrow(getCurrentSchemaVersion(), 152, 'fresh database reaches schema 152');
  closeDatabase();
  console.log('Print job migration: 14/14 passed, 0 failed');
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
