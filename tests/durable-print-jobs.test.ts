/** Real HTTP routes and isolated SQLite; all physical print boundaries are mocked. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-durable-print-jobs-'));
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
const { insertJob, jobById, businessScope, publicJob } = require('../main/printers/job-store');
const {
  enqueueKitchen,
  enqueueReceipt,
  persistAutomaticPrintIntent,
} = require('../main/printers/job-intents');
const { recoverPrintJobs, renderJob } = require('../main/printers/job-worker');
const { snapshotSettings, receiptSnapshot } = require('../main/printers/job-snapshots');
const { withPrintIntents } = require('../main/services/print-intent-hooks');
const { emitDomainEvent } = require('../main/services/domain-events');
const {
  changeContextMiddleware,
  forwardedAttributionHeaders,
} = require('../main/services/change-context');
const { createPrintJobSchema } = require('../main/printers/job-schema');
const { shouldPulseForPayment } = require('../main/printers/drawer-rules');
const { printJobRoutes } = require('../main/routes/print-jobs');
const { printKOT } = require('../main/printers/thermal');
const { kitchenStationRoutes } = require('../main/routes/kitchen-stations');
const express = require('express');
const request = require('supertest');
initDatabase();
let db = getDatabase();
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
app.use(changeContextMiddleware('pos'));
app.use('/api/printers', printerRoutes);
app.use('/api/print-jobs', printJobRoutes);
app.use('/api/cash-sessions', require('../main/routes/cash-sessions').cashSessionRoutes);
app.use('/api/orders', require('../main/routes/orders').orderRoutes);
app.use('/api/bills', require('../main/routes/bills').billRoutes);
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
let sent: { printer: string; bytes: Buffer }[] = [];
let fail: string | null = null;
let mode: 'safe' | 'unknown' = 'safe';
function mockDriver() {
  setPrintJobDriver({
    render: async (j: any) => Buffer.from(j.snapshot_json),
    send: async (p: any, b: Buffer) => {
      assert.equal(db.inTransaction, false, 'no printer I/O in business transaction');
      sent.push({ printer: p.id, bytes: Buffer.from(b) });
      return p.id === fail
        ? {
            ok: false,
            submission: mode === 'safe' ? 'not_submitted' : 'unknown',
            failureClass: 'offline',
            detail: 'Mock unavailable',
          }
        : { ok: true, submission: 'submitted', jobId: 42 };
    },
  });
}
async function check(name: string, fn: () => any) {
  db.prepare('DELETE FROM print_job_items').run();
  db.prepare('DELETE FROM print_jobs').run();
  db.prepare('DELETE FROM print_drawer_claims').run();
  sent = [];
  fail = null;
  mode = 'safe';
  actor = 'owner';
  mockDriver();
  await fn();
  passed++;
  console.log('PASS ' + name);
}
function receipt(orderId: number, method = 'cash', manualKey?: string) {
  let bill: any = db.prepare('SELECT * FROM bills WHERE order_id=?').get(orderId);
  if (!bill) {
    const id = db
      .prepare(
        "INSERT INTO bills(bill_number,order_id,subtotal,total,paid_amount,balance,payment_status,payment_details) VALUES(?,?,20,20,20,0,'paid',?)",
      )
      .run('B-' + orderId, orderId, JSON.stringify([{ method, amount: 20 }])).lastInsertRowid;
    bill = db.prepare('SELECT * FROM bills WHERE id=?').get(id);
  }
  const raw: any = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
  raw.items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(orderId);
  return enqueueReceipt(db, receiptSnapshot(db, raw, bill), { manualKey });
}
const retry = (job: any, body: any = {}, key = 'same-review') =>
  request(app)
    .post('/api/print-jobs/' + job.id + '/retry')
    .set('Idempotency-Key', key)
    .send(body);
async function run() {
  await check('fresh migration and repeat application preserve business rows and identity', () => {
    assert.equal(require('../main/db').getCurrentSchemaVersion(), 152);
    const before = db.prepare('SELECT count(*) n FROM printers').get();
    const scope = businessScope(db);
    createPrintJobSchema(db);
    createPrintJobSchema(db);
    assert.equal(businessScope(db), scope);
    assert.deepEqual(db.prepare('SELECT count(*) n FROM printers').get(), before);
  });
  await check('mixed order creates three independent jobs', async () => {
    const o = order(['juice', 'dessert']);
    enqueueKitchen(db, o.id);
    receipt(o.id);
    await processPrintJobs(db);
    assert.deepEqual(sent.map((s) => s.printer).sort(), ['dessert', 'juice', 'receipt']);
    assert.equal(
      db.prepare("SELECT count(*) n FROM print_jobs WHERE status='submitted'").get().n,
      3,
    );
  });
  await check(
    'legacy kitchen success notifications follow submission once, never enqueue',
    async () => {
      const count = () =>
        db
          .prepare("SELECT count(*) n FROM integration_events WHERE type='kitchen.ticket_printed'")
          .get().n;
      const before = count();
      enqueueKitchen(db, order(['juice']).id);
      assert.equal(count(), before);
      await processPrintJobs(db);
      assert.equal(count(), before + 1);
      await processPrintJobs(db);
      assert.equal(count(), before + 1);
    },
  );
  await check(
    'partial failure preserves successes and targeted retry sends only failed destination',
    async () => {
      const o = order(['juice', 'dessert']);
      const j = enqueueKitchen(db, o.id);
      receipt(o.id);
      fail = 'juice';
      await processPrintJobs(db);
      assert.equal(
        db.prepare("SELECT count(*) n FROM print_jobs WHERE status='submitted'").get().n,
        2,
      );
      const failed = j.find((j: any) => j.printer_id === 'juice');
      assert.equal(jobById(db, failed.id).status, 'failed');
      fail = null;
      sent = [];
      assert.equal((await retry(failed)).status, 200);
      await processPrintJobs(db);
      assert.deepEqual(
        sent.map((s) => s.printer),
        ['juice'],
      );
    },
  );
  await check('duplicate and concurrent kitchen requests are atomically idempotent', async () => {
    const o = order(['juice', 'dessert']);
    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        request(app).post('/api/printers/print-kot').send({ orderId: o.id }),
      ),
    );
    assert(responses.every((r: any) => r.status === 200));
    assert.equal(db.prepare('SELECT count(*) n FROM print_jobs').get().n, 2);
    await Promise.all([processPrintJobs(db), processPrintJobs(db)]);
    assert.equal(sent.length, 2);
  });
  await check(
    'legitimate append is new membership, not a duplicate of earlier ticket',
    async () => {
      const o = order(['juice']);
      const a = enqueueKitchen(db, o.id);
      await processPrintJobs(db);
      const row = db.prepare('SELECT * FROM order_items WHERE id=?').get(o.ids[0]);
      db.prepare(
        'INSERT INTO order_items(order_id,product_id,product_name,unit_price,quantity,subtotal,total,status) VALUES(?,?,?,?,?,?,?,?)',
      ).run(o.id, 'dessert', row.product_name, 10, 1, 10, 10, 'pending');
      const b = enqueueKitchen(db, o.id);
      await processPrintJobs(db);
      assert.equal(b.length, 2);
      assert.equal(sent.length, 2);
      assert.notEqual(a[0].id, b.find((j: any) => j.printer_id === 'dessert').id);
    },
  );
  await check('restart recovers pending but interrupted dispatch becomes uncertain', async () => {
    const o = order(['juice', 'dessert']);
    const j = enqueueKitchen(db, o.id);
    db.prepare("UPDATE print_jobs SET status='dispatching' WHERE id=?").run(j[0].id);
    recoverPrintJobs(db);
    await processPrintJobs(db);
    assert.equal(sent.length, 1);
    assert.equal(jobById(db, j[0].id).status, 'uncertain');
  });
  await check('ambiguous timeout is never automatically retried', async () => {
    const o = order(['juice']);
    const [j] = enqueueKitchen(db, o.id);
    fail = 'juice';
    mode = 'unknown';
    await processPrintJobs(db);
    await processPrintJobs(db);
    recoverPrintJobs(db);
    await processPrintJobs(db);
    assert.equal(sent.length, 1);
    assert.equal(jobById(db, j.id).status, 'uncertain');
    assert.equal(jobById(db, j.id).safe_to_retry, 0);
    assert.equal((await retry(j)).status, 409);
  });
  await check(
    'reviewed uncertain reprint is explicit and duplicate requests return one child',
    async () => {
      const [j] = enqueueKitchen(db, order(['juice']).id);
      db.prepare("UPDATE print_jobs SET status='uncertain'").run();
      const a = await retry(j, { confirmCheckedPaper: true });
      const b = await retry(j, { confirmCheckedPaper: true }, 'other-client-key');
      assert.equal(a.status, 200);
      assert.equal(a.body.job.id, b.body.job.id);
      assert.notEqual(a.body.job.id, j.id);
      await processPrintJobs(db);
      assert.equal(sent.length, 1);
      assert.equal((await request(app).get('/api/print-jobs')).body.jobs.length, 0);
    },
  );
  await check('safe presubmission retries are bounded to three attempts', async () => {
    const [j] = enqueueKitchen(db, order(['juice']).id);
    fail = 'juice';
    for (let i = 0; i < 7; i++) {
      await processPrintJobs(db);
      db.prepare(
        "UPDATE print_jobs SET next_attempt_at=datetime('now','-1 second') WHERE next_attempt_at IS NOT NULL",
      ).run();
    }
    assert.equal(sent.length, 3);
    assert.equal(jobById(db, j.id).attempt_count, 3);
    assert.equal(jobById(db, j.id).status, 'failed');
  });
  await check(
    'snapshot and frozen bytes survive changed order/settings/printer configuration',
    async () => {
      const o = order(['juice']);
      const [j] = enqueueKitchen(db, o.id);
      fail = 'juice';
      await processPrintJobs(db);
      const original = sent[0].bytes;
      db.prepare("UPDATE order_items SET product_name='CHANGED' WHERE order_id=?").run(o.id);
      db.prepare("UPDATE printers SET name='CHANGED' WHERE id='juice'").run();
      fail = null;
      await retry(j);
      await processPrintJobs(db);
      assert.deepEqual(sent[1].bytes, original);
      assert.equal(JSON.parse(jobById(db, j.id).printer_json).name, 'Juice Queue');
      db.prepare("UPDATE printers SET name='Juice Queue' WHERE id='juice'").run();
    },
  );
  await check(
    'same physical printer is serialized even with different configured IDs',
    async () => {
      const o = order(['juice']);
      const printer: any = db.prepare("SELECT * FROM printers WHERE id='juice'").get();
      let active = 0,
        max = 0;
      for (let i = 0; i < 3; i++)
        insertJob(db, {
          operationId: 'serial' + i,
          key: 'serial' + i,
          printer: { ...printer, id: 'alias' + i },
          snapshot: { kind: 'kot', order: { id: o.id }, settings: {}, items: [] },
        });
      setPrintJobDriver({
        render: async () => Buffer.from('test'),
        send: async () => {
          active++;
          max = Math.max(max, active);
          await new Promise((r) => setTimeout(r, 5));
          active--;
          return { ok: true, submission: 'submitted' };
        },
      });
      for (let i = 0; i < 3; i++) await processPrintJobs(db);
      assert.equal(max, 1);
      assert.equal(
        db.prepare("SELECT count(*) n FROM print_jobs WHERE status='submitted'").get().n,
        3,
      );
    },
  );
  await check('blocked printer does not block another physical destination', async () => {
    const o = order(['juice', 'dessert']);
    enqueueKitchen(db, o.id);
    let release: any;
    const held = new Promise<void>((r) => (release = r));
    let other = false;
    setPrintJobDriver({
      render: async () => Buffer.from('test'),
      send: async (p: any) => {
        if (p.id === 'juice') await held;
        else other = true;
        return { ok: true, submission: 'submitted' };
      },
    });
    const work = processPrintJobs(db);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(other, true);
    release();
    await work;
  });
  await check('a backlog on one printer cannot starve another destination', async () => {
    const o = order(['juice']);
    const printer = db.prepare("SELECT * FROM printers WHERE id='juice'").get();
    for (let i = 0; i < 55; i++)
      insertJob(db, {
        operationId: 'backlog' + i,
        key: 'backlog' + i,
        printer,
        snapshot: { kind: 'kot', order: { id: o.id }, settings: {} },
      });
    receipt(o.id);
    await processPrintJobs(db);
    assert.deepEqual(sent.map((s) => s.printer).sort(), ['juice', 'receipt']);
  });
  await check('new work on another printer progresses while a worker tick is blocked', async () => {
    const { startPrintWorker, stopPrintWorker } = require('../main/printers/job-worker');
    const o = order(['juice']);
    enqueueKitchen(db, o.id);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let other = false;
    setPrintJobDriver({
      render: async () => Buffer.from('test'),
      send: async (p: any) => {
        if (p.id === 'juice') await held;
        else other = true;
        return { ok: true, submission: 'submitted' };
      },
    });
    try {
      startPrintWorker();
      await new Promise((r) => setTimeout(r, 25));
      receipt(o.id);
      const deadline = Date.now() + 2500;
      while (!other && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      assert.equal(other, true);
    } finally {
      release();
      await stopPrintWorker();
    }
  });
  await check(
    'original receipt alone claims drawer, safe retry and manual reprint never pulse again',
    async () => {
      db.prepare(
        "INSERT OR REPLACE INTO settings(key,value) VALUES('cash_drawer_pulse_enabled','true')",
      ).run();
      db.prepare(
        "INSERT OR REPLACE INTO settings(key,value) VALUES('cash_drawer_pulse_methods','[\"cash\"]')",
      ).run();
      const o = order(['juice']);
      const j = receipt(o.id);
      fail = 'receipt';
      await processPrintJobs(db);
      const pulse = Buffer.from([0x1b, 0x70]);
      assert(sent[0].bytes.includes(pulse));
      assert(!jobById(db, j.id).bytes.includes(pulse));
      fail = null;
      await retry(j);
      await processPrintJobs(db);
      assert(!sent[1].bytes.includes(pulse));
      receipt(o.id, 'cash', 'manual-authorized');
      await processPrintJobs(db);
      assert(!sent[2].bytes.includes(pulse));
      assert.equal(db.prepare('SELECT count(*) n FROM print_drawer_claims').get().n, 1);
    },
  );
  for (const method of ['cash', 'card', 'Instapay', 'Vodafone Cash', 'wallet', 'deferred'])
    await check('configured drawer allowlist: ' + method, () => {
      const b = { payment_details: JSON.stringify([{ method, amount: 20 }]) };
      assert.equal(
        shouldPulseForPayment(b, db, { cash_drawer_pulse_methods: JSON.stringify([method]) }),
        true,
      );
      assert.equal(shouldPulseForPayment(b, db, { cash_drawer_pulse_methods: '[]' }), false);
      assert.equal(
        shouldPulseForPayment({ payment_details: [{ method, amount: 0 }] }, db, {
          cash_drawer_pulse_methods: JSON.stringify([method]),
        }),
        false,
      );
    });
  await check('unpaid/deferred receipt cannot claim a paid receipt drawer operation', () => {
    const o = order(['juice']);
    const j = receipt(o.id);
    db.prepare("UPDATE bills SET payment_status='unpaid',payment_details=NULL WHERE id=?").run(
      j.bill_id,
    );
    assert.equal(receipt(o.id).drawer_key, null);
  });
  for (const name of ['Instapay', 'Vodafone Cash'])
    await check('custom payment ID resolves its configured drawer rule: ' + name, () => {
      const id = Number(
        db.prepare('INSERT INTO payment_methods(name) VALUES(?)').run(name).lastInsertRowid,
      );
      const bill = { payment_details: [{ method: 'custom', payment_method_id: id, amount: 20 }] };
      assert.equal(
        shouldPulseForPayment(bill, db, { cash_drawer_pulse_methods: JSON.stringify([name]) }),
        true,
      );
      assert.equal(
        shouldPulseForPayment(bill, db, { cash_drawer_pulse_methods: '["cash"]' }),
        false,
      );
    });
  await check(
    'another business cannot read or recover a job and server receipt restrictions remain enforced',
    async () => {
      const job = receipt(order(['juice']).id);
      db.prepare(
        "INSERT OR REPLACE INTO settings(key,value) VALUES('server_app_bill_printing_enabled','false')",
      ).run();
      actor = 'server';
      assert.equal((await request(app).get('/api/print-jobs/' + job.id)).status, 404);
      assert.equal((await retry(job)).status, 404);
      actor = 'owner';
      db.prepare("UPDATE print_jobs SET tenant_id='another-business' WHERE id=?").run(job.id);
      assert.equal(jobById(db, job.id), undefined);
      assert.equal((await request(app).get('/api/print-jobs/' + job.id)).status, 404);
    },
  );
  await check(
    'hidden receipts cannot crowd out table-staff kitchen failure notifications',
    async () => {
      const o = order(['juice']);
      insertJob(db, {
        operationId: 'visible-kitchen',
        key: 'visible-kitchen',
        error: 'Mock failure',
        snapshot: { kind: 'kot', order: { id: o.id }, settings: {} },
      });
      for (let i = 0; i < 21; i++)
        insertJob(db, {
          operationId: 'hidden-' + i,
          key: 'hidden-' + i,
          error: 'Mock failure',
          snapshot: { kind: 'receipt', order: { id: o.id }, settings: {} },
        });
      actor = 'server';
      const r = await request(app).get('/api/print-jobs');
      assert.equal(r.status, 200);
      assert.equal(r.body.jobs.length, 1);
      assert.equal(r.body.jobs[0].document_type, 'kot');
    },
  );
  await check('kitchen and delivery jobs never carry drawer claims', async () => {
    const o = order(['juice']);
    const [j] = enqueueKitchen(db, o.id);
    assert.equal(j.drawer_key, null);
    await processPrintJobs(db);
    assert(!sent[0].bytes.includes(Buffer.from([0x1b, 0x70])));
    const p = db.prepare("SELECT * FROM printers WHERE id='receipt'").get();
    const slip = insertJob(db, {
      operationId: 'slip',
      key: 'slip',
      printer: p,
      snapshot: { kind: 'delivery_slip', order: { id: o.id }, settings: {} },
    });
    assert.equal(slip.drawer_key, null);
  });
  await check('customer receipt uses application default independently of Windows default', () => {
    assert.equal(receipt(order(['juice']).id).printer_id, 'receipt');
    db.prepare('UPDATE printers SET is_default=0').run();
    const j = receipt(order(['juice']).id);
    assert.equal(j.printer_id, null);
    assert.equal(j.status, 'failed');
    db.prepare("UPDATE printers SET is_default=1 WHERE id='receipt'").run();
  });
  await check('tenant isolation and reassignment authorization are backend enforced', async () => {
    const [j] = enqueueKitchen(db, order(['juice']).id);
    db.prepare("UPDATE print_jobs SET status='failed',safe_to_retry=1 WHERE id=?").run(j.id);
    assert.equal((await retry(j, { tenant_id: 'other-business' })).status, 404);
    actor = 'server';
    assert.equal((await retry(j, { printerId: 'dessert' })).status, 403);
    actor = 'owner';
    const changed = await retry(j, { printerId: 'dessert' });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.job.printer_id, 'dessert');
  });
  await check('public recovery records do not expose document or customer snapshots', () => {
    const [j] = enqueueKitchen(db, order(['juice']).id);
    const view = publicJob(j);
    assert(!('snapshot_json' in view));
    assert(!('bytes' in view));
  });
  await check('terminal items and scheduled orders cannot create ordinary jobs', () => {
    const o = order(['juice', 'dessert'], 'delivery', ['cancelled', 'served']);
    assert.equal(enqueueKitchen(db, o.id).length, 0);
    db.prepare("UPDATE orders SET release_status='scheduled' WHERE id=?").run(o.id);
    assert.throws(() => enqueueKitchen(db, o.id), /release/);
  });
  for (const status of ['cancelled', 'voided', 'refunded', 'ready', 'served'])
    await check('queued kitchen work is held when its item becomes ' + status, async () => {
      const o = order(['juice', 'dessert']);
      const jobs = enqueueKitchen(db, o.id);
      db.prepare('UPDATE order_items SET status=? WHERE id=?').run(status, o.ids[0]);
      await processPrintJobs(db);
      await processPrintJobs(db);
      assert.deepEqual(
        sent.map((s) => s.printer),
        ['dessert'],
      );
      const held = jobById(db, jobs.find((j: any) => j.printer_id === 'juice').id);
      assert.equal(held.status, 'failed');
      assert.equal(held.safe_to_retry, 0);
      assert.equal((await retry(held)).status, 409);
    });
  await check(
    'unassigned items persist actionable failure without customer-printer fallback',
    () => {
      const j = enqueueKitchen(db, order(['juice', 'other']).id);
      assert.equal(j.length, 2);
      assert.equal(j.find((j: any) => j.status === 'failed').printer_id, null);
      assert(!j.some((j: any) => j.printer_id === 'receipt'));
    },
  );
  await check('restore cannot silently replay pending history from an older backup', async () => {
    const [j] = enqueueKitchen(db, order(['juice']).id);
    recoverPrintJobs(db, true);
    await processPrintJobs(db);
    assert.equal(sent.length, 0);
    assert.equal(jobById(db, j.id).status, 'uncertain');
  });
  await check('business transaction commits print intent before frontend follow-up', async () => {
    app.post('/test/intent', (req: any, res: any) => {
      const o = order(['juice', 'dessert']);
      db.transaction(() =>
        withPrintIntents(db, () => emitDomainEvent('order.created', { entity_id: String(o.id) })),
      )();
      res.json(o);
    });
    const r = await request(app).post('/test/intent').set('x-print-host', 'true');
    assert.equal(r.status, 200);
    assert.equal(db.prepare('SELECT count(*) n FROM print_jobs').get().n, 2);
    assert.equal(sent.length, 0);
    await processPrintJobs(db);
    assert.equal(sent.length, 2);
  });
  await check(
    'append intents exclude older unprinted items when auto printing was previously disabled',
    async () => {
      const o = order(['juice', 'dessert']);
      app.post('/test/append-intent', (req: any, res: any) => {
        require('../main/db').withTxn(() =>
          require('../main/db').recordOrderAudit(db, {
            orderId: o.id,
            actorUserId: 'owner',
            action: 'items_added',
            details: { item_ids: [o.ids[1]] },
          }),
        );
        res.json({ ok: true });
      });
      const response = await request(app)
        .post('/test/append-intent')
        .set('x-print-host', 'true')
        .send({});
      assert.equal(response.status, 200);
      await processPrintJobs(db);
      assert.deepEqual(
        sent.map((s) => s.printer),
        ['dessert'],
      );
      assert.equal(db.prepare('SELECT count(*) n FROM print_job_items').get().n, 1);
    },
  );
  await check('rollback rolls back print intent and never invokes transport', () => {
    const before = db.prepare('SELECT count(*) n FROM orders').get().n;
    assert.throws(() =>
      db.transaction(() =>
        withPrintIntents(db, () => {
          const o = order(['juice']);
          emitDomainEvent('order.created', { entity_id: String(o.id) });
          throw new Error('rollback');
        }),
      )(),
    );
    assert.equal(db.prepare('SELECT count(*) n FROM orders').get().n, before);
    assert.equal(db.prepare('SELECT count(*) n FROM print_jobs').get().n, 0);
    assert.equal(sent.length, 0);
  });
  await check('real renderer captures ESC/POS without physical I/O or drawer bytes', async () => {
    const j = receipt(order(['juice']).id);
    const b = await renderJob(j);
    assert(b.length > 30);
    assert(!b.includes(Buffer.from([0x1b, 0x70])));
    assert.equal(windowsJobs.length, 0);
  });

  await check(
    'duplicate checkout and payment requests preserve a single authoritative printing intent',
    async () => {
      const shift = await request(app)
        .post('/api/cash-sessions/open')
        .send({ opening_float_cents: 0 });
      assert.equal(shift.status, 200, JSON.stringify(shift.body));
      const headers = {
        'Idempotency-Key': 'durable-checkout-1',
        'x-print-host': 'true',
        'x-print-receipt': 'true',
      };
      const body = { type: 'takeaway', items: [{ product_id: 'juice', quantity: 1 }] };
      const created = await request(app).post('/api/orders').set(headers).send(body);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const duplicated = await request(app).post('/api/orders').set(headers).send(body);
      assert.equal(duplicated.status, 200, JSON.stringify(duplicated.body));
      assert.equal(created.body.order.id, duplicated.body.order.id);
      const bill = await request(app)
        .post('/api/bills/generate')
        .send({ order_id: created.body.order.id });
      assert.equal(bill.status, 201, JSON.stringify(bill.body));
      const pay = () =>
        request(app)
          .post('/api/bills/' + bill.body.bill.id + '/payment')
          .set({ ...headers, 'Idempotency-Key': 'durable-pay-1' })
          .send({ method: 'cash', amount: null });
      const [a, b] = await Promise.all([pay(), pay()]);
      assert.equal(a.status, 200, JSON.stringify(a.body));
      assert.equal(b.status, 200, JSON.stringify(b.body));
      assert.equal(
        db.prepare("SELECT count(*) n FROM print_jobs WHERE document_type='receipt'").get().n,
        1,
      );
      assert.equal(sent.length, 0);
      fail = 'juice';
      await processPrintJobs(db);
      assert.equal(
        db.prepare('SELECT payment_status FROM bills WHERE id=?').get(bill.body.bill.id)
          .payment_status,
        'paid',
      );
    },
  );

  await check(
    'table staff persist running receipt and kitchen intents before frontend printing',
    async () => {
      db.prepare(
        "INSERT OR REPLACE INTO settings(key,value) VALUES('server_app_bill_printing_enabled','true')",
      ).run();
      app.post('/test/table', changeContextMiddleware('server_app'), (req: any, res: any) => {
        const o = order(['juice'], 'table');
        db.transaction(() =>
          withPrintIntents(db, () => emitDomainEvent('order.created', { entity_id: String(o.id) })),
        )();
        res.json(o);
      });
      const r = await request(app).post('/test/table').send({});
      assert.equal(r.status, 200);
      const jobs = db.prepare('SELECT * FROM print_jobs').all();
      assert.equal(jobs.length, 2);
      const slip = jobs.find((j: any) => j.document_type === 'receipt');
      assert.equal(JSON.parse(slip.snapshot_json).bill.payment_status, 'unpaid');
      assert.equal(slip.drawer_key, null);
      assert.equal(sent.length, 0);
    },
  );
  await check(
    'prepaid release and repeated release persist only one original kitchen job',
    async () => {
      const o = order(['juice']);
      db.prepare(
        "UPDATE orders SET release_status='scheduled',dispatch_policy='on_payment',checkout_stage='paid' WHERE id=?",
      ).run(o.id);
      receipt(o.id);
      const { releaseScheduledOrder } = require('../main/services/scheduled-orders');
      const a = await releaseScheduledOrder(db, o.id, { trigger: 'payment', actorUserId: 'owner' });
      assert.equal(a.outcome, 'released');
      await releaseScheduledOrder(db, o.id, { trigger: 'payment', actorUserId: 'owner' });
      assert.equal(
        db.prepare("SELECT count(*) n FROM print_jobs WHERE document_type='kot'").get().n,
        1,
      );
      assert.equal(sent.length, 0);
    },
  );
  await check(
    'explicit manual receipt reprints remain possible while automatic repeats deduplicate',
    async () => {
      const o = order(['juice']);
      const j = receipt(o.id);
      const manual = await request(app)
        .post('/api/printers/print-bill')
        .set('Idempotency-Key', 'manual-click')
        .send({ billId: j.bill_id, automatic: false });
      assert.equal(manual.status, 200);
      assert.notEqual(manual.body.jobs[0].id, j.id);
      const automatic = await request(app)
        .post('/api/printers/print-bill')
        .send({ billId: j.bill_id, automatic: true });
      assert.equal(automatic.body.jobs[0].id, j.id);
      assert.equal(db.prepare('SELECT count(*) n FROM print_jobs').get().n, 2);
      assert.equal(jobById(db, manual.body.jobs[0].id).drawer_key, null);
    },
  );
  function legacyPrintedBill() {
    const o = order(['juice']);
    const prior = receipt(o.id);
    db.prepare('DELETE FROM print_jobs WHERE id=?').run(prior.id);
    db.prepare("UPDATE bills SET printed_at=datetime('now') WHERE id=?").run(prior.bill_id);
    return { o, bill: db.prepare('SELECT * FROM bills WHERE id=?').get(prior.bill_id) };
  }
  await check(
    'pre-queue receipt history requires review instead of automatic duplicate output',
    async () => {
      const { o } = legacyPrintedBill();
      const job = receipt(o.id);
      assert.equal(job.status, 'uncertain');
      assert.equal(job.drawer_key, null);
      await processPrintJobs(db);
      assert.equal(sent.length, 0);
      assert.equal((await retry(job)).status, 409);
    },
  );
  await check('an explicit legacy receipt reprint cannot repeat the drawer action', async () => {
    const { bill } = legacyPrintedBill();
    const response = await request(app)
      .post('/api/printers/print-bill')
      .set('Idempotency-Key', 'legacy-reprint')
      .send({ billId: bill.id, automatic: false });
    assert.equal(response.status, 200);
    assert.equal(jobById(db, response.body.jobs[0].id).drawer_key, null);
    await processPrintJobs(db);
    assert.equal(sent.length, 1);
    assert(!sent[0].bytes.includes(Buffer.from([0x1b, 0x70])));
  });
  await check(
    'a fresh payment remains eligible despite an earlier unpaid receipt history',
    async () => {
      const { o, bill } = legacyPrintedBill();
      const raw = db.prepare('SELECT * FROM orders WHERE id=?').get(o.id);
      raw.items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(o.id);
      const job = enqueueReceipt(db, receiptSnapshot(db, raw, bill), { fromPayment: true });
      assert.equal(job.status, 'pending');
      assert(job.drawer_key);
      await processPrintJobs(db);
      assert.equal(sent.length, 1);
      assert(sent[0].bytes.includes(Buffer.from([0x1b, 0x70])));
    },
  );
  await check(
    'exact-balance settlement persists its paid receipt without a second payment event',
    async () => {
      const { o, bill } = legacyPrintedBill();
      app.post('/test/exact-settlement', (req: any, res: any) => {
        require('../main/db').withTxn(() =>
          emitDomainEvent('bill.paid', { entity_id: String(bill.id), order_id: String(o.id) }),
        );
        res.json({ ok: true });
      });
      const r = await request(app)
        .post('/test/exact-settlement')
        .set('x-print-host', 'true')
        .set('x-print-receipt', 'true')
        .send({});
      assert.equal(r.status, 200);
      const jobs = db.prepare("SELECT * FROM print_jobs WHERE document_type='receipt'").all();
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0].status, 'pending');
    },
  );
  for (const method of ['cash', 'Instapay'])
    await check(
      'a later legitimate payment has its own receipt identity and drawer rule: ' + method,
      async () => {
        db.prepare(
          "INSERT OR REPLACE INTO settings(key,value) VALUES('cash_drawer_pulse_enabled','true')",
        ).run();
        db.prepare(
          "INSERT OR REPLACE INTO settings(key,value) VALUES('cash_drawer_pulse_methods','[\"cash\"]')",
        ).run();
        const o = order(['juice']);
        const original = receipt(o.id);
        await processPrintJobs(db);
        const payment =
          method === 'cash'
            ? { method: 'cash', amount: 5 }
            : {
                method: 'custom',
                amount: 5,
                payment_method_id: db
                  .prepare("SELECT id FROM payment_methods WHERE name='Instapay'")
                  .get().id,
              };
        db.prepare('UPDATE bills SET total=25,paid_amount=25,payment_details=? WHERE id=?').run(
          JSON.stringify([{ method: 'cash', amount: 20 }, payment]),
          original.bill_id,
        );
        const raw = db.prepare('SELECT * FROM orders WHERE id=?').get(o.id);
        raw.items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(o.id);
        const bill = db.prepare('SELECT * FROM bills WHERE id=?').get(original.bill_id);
        const updated = enqueueReceipt(db, receiptSnapshot(db, raw, bill), { fromPayment: true });
        assert.notEqual(updated.id, original.id);
        assert.equal(
          enqueueReceipt(db, receiptSnapshot(db, raw, bill), { fromPayment: true }).id,
          updated.id,
        );
        await processPrintJobs(db);
        assert.equal(sent.length, 2);
        assert.equal(sent[1].bytes.includes(Buffer.from([0x1b, 0x70])), method === 'cash');
        assert.equal(JSON.parse(jobById(db, original.id).snapshot_json).bill.total, 20);
      },
    );
  await check('pending jobs survive closing and reopening the isolated store', async () => {
    const [job] = enqueueKitchen(db, order(['juice']).id);
    const scope = businessScope(db);
    closeDatabase();
    initDatabase();
    db = getDatabase();
    recoverPrintJobs(db);
    assert.equal(businessScope(db), scope);
    assert.equal(jobById(db, job.id).status, 'pending');
    await processPrintJobs(db);
    assert.equal(sent.length, 1);
    assert.equal(jobById(db, job.id).status, 'submitted');
  });
  await check(
    'a store closed during transport recovers uncertain and never blindly repeats',
    async () => {
      const [job] = enqueueKitchen(db, order(['juice']).id);
      let release!: () => void;
      let submissions = 0;
      const held = new Promise<void>((r) => (release = r));
      setPrintJobDriver({
        render: async () => Buffer.from('original'),
        send: async () => {
          submissions++;
          await held;
          return { ok: true, submission: 'submitted' };
        },
      });
      const interrupted = processPrintJobs(db).catch(() => {});
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(jobById(db, job.id).status, 'dispatching');
      assert(jobById(db, job.id).bytes);
      closeDatabase();
      initDatabase();
      db = getDatabase();
      recoverPrintJobs(db);
      release();
      await interrupted;
      await processPrintJobs(db);
      assert.equal(jobById(db, job.id).status, 'uncertain');
      assert.equal(submissions, 1);
    },
  );
  console.log(`Durable print jobs: ${passed}/${passed} cases passed, 0 failed`);
}
run()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => {
    closeDatabase();
    Module._load = originalLoad;
    childProcess.execFile = originalExecFile;
  });
