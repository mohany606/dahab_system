/** Real HTTP routes and isolated SQLite; all physical print boundaries are mocked. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-kitchen-print-routing-'));
const jobs: { station: string; printer: string; items: any[] }[] = [];
let failedPrinter: string | null = null;
let thrownPrinter: string | null = null;
const windowsJobs: { name: string; bytes: Buffer }[] = [];
const childProcess = require('node:child_process');
const originalExecFile = childProcess.execFile;
const fakeExecFile: any = () => {
  throw new Error('Unexpected child process in printing test');
};
fakeExecFile[promisify.custom] = async (_file: string, _args: string[], options: any) => {
  assert(options.env.FLO_PRINTER_NAME, 'only the mocked named Windows transport may execute');
  windowsJobs.push({
    name: options.env.FLO_PRINTER_NAME,
    bytes: fs.readFileSync(options.env.FLO_PRINT_FILE),
  });
  return { stdout: 'FLO_PRINT_JOB_ID=99', stderr: '' };
};
childProcess.execFile = fakeExecFile;
Module._load = function (request: string, parent: any, isMain: boolean) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  const real = originalLoad.apply(this, arguments as any);
  return real;
};
const { initDatabase, getDatabase, closeDatabase, now } = require('../main/db');
const { printerRoutes, autoPrintReleasedOrderKot } = require('../main/routes/printers');
const { processPrintJobs, setPrintJobDriver } = require('../main/printers/job-worker');
const { printKOT } = require('../main/printers/thermal');
const { kitchenStationRoutes } = require('../main/routes/kitchen-stations');
const express = require('express');
const request = require('supertest');
initDatabase();
const db = getDatabase();
for (const [key, value] of Object.entries({
  country: 'EG',
  currency: 'EGP',
  timezone: 'Africa/Cairo',
  auto_print_kot: 'true',
  kot_printing_enabled: 'true',
})) {
  db.prepare('INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES(?,?,?)').run(
    key,
    value,
    now(),
  );
}
for (const role of ['owner', 'server'])
  db.prepare('INSERT INTO users(id,name,email,password,role,is_active) VALUES(?,?,?,?,?,1)').run(
    role,
    role,
    `${role}@example.test`,
    'unused',
    role,
  );
for (const [id, name, isDefault] of [
  ['receipt', 'Receipt Queue', 1],
  ['juice', 'Juice Queue', 0],
  ['dessert', 'Dessert Queue', 0],
]) {
  db.prepare(
    "INSERT INTO printers(id,name,connection_type,is_default,profile_id) VALUES(?,?,'usb',?,'escpos-impact-76')",
  ).run(id, name, isDefault);
}
for (const id of ['juice', 'dessert', 'other', 'child']) {
  db.prepare('INSERT INTO categories(id,name,parent_id) VALUES(?,?,?)').run(
    id,
    id,
    id === 'child' ? 'juice' : null,
  );
  db.prepare('INSERT INTO products(id,name,category_id,price) VALUES(?,?,?,10)').run(id, id, id);
}
for (const id of ['juice', 'dessert'])
  db.prepare(
    'INSERT INTO kitchen_stations(id,name,category_ids,printer_id,is_active) VALUES(?,?,?,?,1)',
  ).run(id, `${id} station`, JSON.stringify([id]), id);

setPrintJobDriver({
  render: async (job: any) => Buffer.from(job.snapshot_json),
  send: async (printer: any, bytes: Buffer) => {
    assert(!db.inTransaction);
    const snapshot = JSON.parse(bytes.toString());
    if (snapshot.kind === 'kot')
      jobs.push({ station: snapshot.stationName, printer: printer.id, items: snapshot.items });
    else windowsJobs.push({ name: printer.name, bytes });
    if (printer.id === thrownPrinter) throw new Error('Mock transport exception');
    return printer.id === failedPrinter
      ? {
          ok: false,
          detail: 'Mock printer offline',
          failureClass: 'offline',
          submission: 'not_submitted',
        }
      : { ok: true, submission: 'submitted' };
  },
});

let actor = 'owner';
const app = express();
app.use(express.json());
app.use((req: any, _res: any, next: any) => {
  req.user = { userId: actor, role: actor };
  next();
});
app.use('/api/printers', printerRoutes);
app.use('/api/kitchen-stations', kitchenStationRoutes);
let sequence = 0;
function order(products: string[], type = 'dine_in', statuses: string[] = []) {
  const id = Number(
    db
      .prepare(
        "INSERT INTO orders(order_number,status,type,subtotal,total,release_status,created_at,updated_at) VALUES(?,'pending',?,20,20,'released',?,?)",
      )
      .run(`TEST-${++sequence}`, type, now(), now()).lastInsertRowid,
  );
  const ids = products.map((product, i) =>
    Number(
      db
        .prepare(
          'INSERT INTO order_items(order_id,product_id,product_name,unit_price,quantity,subtotal,total,status,created_at,updated_at) VALUES(?,?,?,10,1,10,10,?,?,?)',
        )
        .run(id, product, product, statuses[i] ?? 'pending', now(), now()).lastInsertRowid,
    ),
  );
  return { id, ids };
}
const kot = async (id: number, extra: any = {}) => {
  const r = await request(app)
    .post('/api/printers/print-kot')
    .send({ orderId: id, ...extra });
  await processPrintJobs(db);
  return r;
};
let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  db.prepare("UPDATE print_jobs SET next_attempt_at=NULL WHERE status='failed'").run();
  jobs.length = 0;
  failedPrinter = null;
  thrownPrinter = null;
  actor = 'owner';
  await fn();
  passed++;
  console.log(`PASS ${name}`);
}
async function run() {
  await check('juice-only destination', async () => {
    assert.equal((await kot(order(['juice']).id)).status, 200);
    assert.deepEqual(
      jobs.map((j) => j.printer),
      ['juice'],
    );
  });
  await check('dessert-only destination', async () => {
    assert.equal((await kot(order(['dessert']).id)).status, 200);
    assert.deepEqual(
      jobs.map((j) => j.printer),
      ['dessert'],
    );
  });
  await check('mixed order splits without receipt printer', async () => {
    const o = order(['juice', 'dessert']);
    assert.equal((await kot(o.id)).status, 200);
    assert.deepEqual(
      jobs.map((j) => [j.printer, j.items.map((i) => i.product_id)]),
      [
        ['juice', ['juice']],
        ['dessert', ['dessert']],
      ],
    );
  });
  for (const selection of [
    { stationId: 'dessert' },
    { stationName: 'dessert station' },
    { stationId: 'dessert', stationName: 'stale label' },
  ]) {
    await check(`explicit selection ${JSON.stringify(selection)}`, async () => {
      assert.equal((await kot(order(['juice', 'dessert']).id, selection)).status, 200);
      assert.deepEqual(
        jobs.map((j) => [j.printer, j.items.length]),
        [['dessert', 1]],
      );
    });
  }
  await check('invalid and inactive selections are structured failures', async () => {
    const o = order(['juice']);
    for (const selection of [{ stationId: 'missing' }, { stationId: '' }, { stationId: 123 }]) {
      const r = await kot(o.id, selection);
      assert.equal(r.status, 422);
      assert(r.body.code.startsWith('KOT_STATION_'));
    }
    db.prepare("UPDATE kitchen_stations SET is_active=0 WHERE id='juice'").run();
    assert.equal((await kot(o.id, { stationId: 'juice' })).body.code, 'KOT_STATION_UNCONFIGURED');
    db.prepare("UPDATE kitchen_stations SET is_active=1 WHERE id='juice'").run();
    assert.equal(jobs.length, 0);
  });
  await check('ambiguous station names require stable ID', async () => {
    db.prepare("UPDATE kitchen_stations SET name='juice station' WHERE id='dessert'").run();
    assert.equal(
      (await kot(order(['juice']).id, { stationName: 'juice station' })).body.code,
      'KOT_STATION_AMBIGUOUS',
    );
    db.prepare("UPDATE kitchen_stations SET name='dessert station' WHERE id='dessert'").run();
    assert.equal(jobs.length, 0);
  });
  await check('unassigned items fail without discarding valid destinations', async () => {
    const r = await kot(order(['juice', 'other']).id);
    assert.equal(r.status, 422);
    assert.equal(
      r.body.results.find((j: any) => j.status === 'failed').failure_class,
      'not_configured',
    );
    assert.deepEqual(
      jobs.map((j) => j.printer),
      ['juice'],
    );
    assert.equal(r.body.results.length, 2);
    assert.equal(r.body.partial, true);
    assert.equal(r.body.stage, 'prepare');
  });
  await check('missing printer does not reroute to receipt or catch-all', async () => {
    db.prepare(
      "INSERT INTO kitchen_stations(id,name,printer_id,is_active) VALUES('fallback','Explicit catch-all','dessert',1)",
    ).run();
    db.prepare("UPDATE kitchen_stations SET printer_id=NULL WHERE id='juice'").run();
    const r = await kot(order(['juice', 'dessert']).id);
    assert.equal(r.status, 422);
    assert.equal(
      r.body.results.find((j: any) => j.status === 'failed').failure_class,
      'not_configured',
    );
    assert.deepEqual(
      jobs.map((j) => j.printer),
      ['dessert'],
    );
    db.prepare("UPDATE kitchen_stations SET printer_id='juice' WHERE id='juice'").run();
    db.prepare("DELETE FROM kitchen_stations WHERE id='fallback'").run();
  });
  await check('immediate parent category and explicit catch-all remain supported', async () => {
    assert.equal((await kot(order(['child']).id)).status, 200);
    assert.equal(jobs[0].printer, 'juice');
    db.prepare(
      "INSERT INTO kitchen_stations(id,name,printer_id,is_active) VALUES('catchall','Catch-all','dessert',1)",
    ).run();
    assert.equal((await kot(order(['other']).id)).status, 200);
    assert.equal(jobs[1].station, 'Catch-all');
    db.prepare("DELETE FROM kitchen_stations WHERE id='catchall'").run();
  });
  await check(
    'terminal and ready-made lines are excluded even with stale client status',
    async () => {
      const statuses = [
        'cancelled',
        'voided',
        'void_adjustment',
        'refunded',
        'ready',
        'served',
        'completed',
        'pending',
      ];
      const o = order(
        statuses.map(() => 'juice'),
        'dine_in',
        statuses,
      );
      db.prepare('UPDATE order_items SET requires_kitchen=0 WHERE id=?').run(o.ids[7]);
      const items = o.ids.map((id) => ({ id, product_id: 'juice', status: 'pending' }));
      const r = await kot(o.id, { items });
      assert.equal(r.status, 200);
      assert.equal(r.body.skipped, true);
      assert.equal(jobs.length, 0);
    },
  );
  await check('scheduled orders cannot print before release', async () => {
    const o = order(['juice']);
    db.prepare("UPDATE orders SET release_status='scheduled' WHERE id=?").run(o.id);
    assert.equal((await kot(o.id)).status, 409);
    assert.equal(jobs.length, 0);
  });
  await check('append-only request prints only added rows', async () => {
    const o = order(['juice', 'dessert']);
    const item = db.prepare('SELECT * FROM order_items WHERE id=?').get(o.ids[1]);
    assert.equal((await kot(o.id, { items: [item] })).status, 200);
    assert.deepEqual(
      jobs.map((j) => j.printer),
      ['dessert'],
    );
  });
  await check(
    'persisted item identity determines the station despite stale caller fields',
    async () => {
      const o = order(['juice', 'dessert']);
      assert.equal(
        (await kot(o.id, { items: [{ id: o.ids[1], product_id: 'juice', status: 'pending' }] }))
          .status,
        200,
      );
      assert.deepEqual(
        jobs.map((j) => j.printer),
        ['dessert'],
      );
    },
  );
  await check(
    'unconfigured empty stations do not shadow an explicit kitchen catch-all',
    async () => {
      db.prepare(
        "INSERT INTO kitchen_stations(id,name,is_active) VALUES('no-printer','KDS only',1)",
      ).run();
      db.prepare(
        "INSERT INTO kitchen_stations(id,name,printer_id,is_active) VALUES('fallback','Explicit catch-all','dessert',1)",
      ).run();
      assert.equal((await kot(order(['other']).id)).status, 200);
      assert.deepEqual(
        jobs.map((j) => j.printer),
        ['dessert'],
      );
      db.prepare("DELETE FROM kitchen_stations WHERE id IN ('fallback','no-printer')").run();
    },
  );
  for (const type of ['dine_in', 'delivery', 'table']) {
    await check(`${type} committed order/payment survives printer failure`, async () => {
      const o = order(['juice', 'dessert'], type);
      failedPrinter = 'juice';
      const billId = Number(
        db
          .prepare(
            "INSERT INTO bills(bill_number,order_id,subtotal,total,paid_amount,balance,payment_status,payment_details) VALUES(?,?,20,20,20,0,'paid',?)",
          )
          .run(`B-${o.id}`, o.id, JSON.stringify([{ method: 'cash', amount: 20 }])).lastInsertRowid,
      );
      const before = db.prepare('SELECT * FROM bills WHERE id=?').get(billId);
      assert.equal((await kot(o.id)).status, 200);
      assert.deepEqual(
        jobs.map((j) => j.printer),
        ['juice', 'dessert'],
      );
      assert.deepEqual(db.prepare('SELECT * FROM bills WHERE id=?').get(billId), before);
      assert(db.prepare('SELECT id FROM orders WHERE id=?').get(o.id));
    });
  }
  await check('table staff can print mixed orders without ownership gating', async () => {
    actor = 'server';
    assert.equal((await kot(order(['juice', 'dessert'], 'table').id)).status, 200);
    assert.equal(jobs.length, 2);
  });
  await check('thrown transport errors do not stop other stations', async () => {
    thrownPrinter = 'juice';
    assert.equal((await kot(order(['juice', 'dessert']).id)).status, 200);
    assert.equal(jobs.length, 2);
  });
  await check(
    'automatic released kitchen printing uses the same routing and exclusions',
    async () => {
      const o = order(['juice', 'dessert', 'juice'], 'delivery', [
        'pending',
        'pending',
        'cancelled',
      ]);
      assert.equal((await autoPrintReleasedOrderKot(db, o.id)).jobs.length, 2);
      await processPrintJobs(db);
      assert.equal(jobs.length, 2);
      assert.equal(jobs.flatMap((j) => j.items).length, 2);
    },
  );
  await check('direct KOT transport refuses a missing explicit printer', async () => {
    assert.equal((await printKOT({}, [], 'Kitchen')).ok, false);
    assert.equal(windowsJobs.length, 0);
  });
  await check(
    'automatic release reports unrouted items without using the receipt printer',
    async () => {
      assert.equal(
        (await autoPrintReleasedOrderKot(db, order(['other']).id)).jobs[0].status,
        'failed',
      );
      assert.equal(jobs.length + windowsJobs.length, 0);
    },
  );
  await check(
    'receipt uses application queue, not Windows default, with existing payment truth',
    async () => {
      const o = order(['juice']);
      const id = Number(
        db
          .prepare(
            "INSERT INTO bills(bill_number,order_id,subtotal,total,paid_amount,balance,payment_status,payment_details) VALUES(?,?,20,20,20,0,'paid',?)",
          )
          .run(`RECEIPT-${o.id}`, o.id, JSON.stringify([{ method: 'cash', amount: 20 }]))
          .lastInsertRowid,
      );
      const r = await request(app).post('/api/printers/print-bill').send({ billId: id });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      await processPrintJobs(db);
      assert.equal(windowsJobs.at(-1)?.name, 'Receipt Queue');
      assert(windowsJobs.at(-1)!.bytes.length > 0);
    },
  );
  await check('station configuration rejects browser-only printers', async () => {
    db.prepare(
      "INSERT INTO printers(id,name,connection_type) VALUES('web','Browser only','webusb')",
    ).run();
    assert.equal(
      (
        await request(app)
          .post('/api/kitchen-stations')
          .send({ name: 'Invalid', printer_id: 'web' })
      ).status,
      400,
    );
  });
  console.log(`Kitchen print routing: ${passed}/${passed} cases passed, 0 failed`);
}
run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    closeDatabase();
    Module._load = originalLoad;
    childProcess.execFile = originalExecFile;
  });
