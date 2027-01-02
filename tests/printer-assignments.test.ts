/** Owner assignment API with isolated SQLite and fake Windows queues/transport. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const Module = require('module'),
  originalLoad = Module._load;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-printer-assignments-'));
let detected: any[] = [];
let detectFails = false;
const printBytes: Buffer[] = [];
Module._load = function (request: string, parent: any, isMain: boolean) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => dir, getVersion: () => 'test' } };
  const loaded = originalLoad.apply(this, arguments as any);
  if (request === '../printers/thermal')
    return {
      ...loaded,
      detectConnectedPrinters: async () => {
        if (detectFails) throw Error('Mock unavailable');
        return detected;
      },
      printViaUSB: async (b: Buffer) => {
        printBytes.push(b);
        return { ok: true, submission: 'submitted' };
      },
    };
  return loaded;
};
const { initDatabase, getDatabase, closeDatabase, getCurrentSchemaVersion } = require('../main/db');
initDatabase();
let db = getDatabase();
const express = require('express'),
  request = require('supertest');
const { printerAssignmentRoutes } = require('../main/routes/printer-assignments');
const { printerRoutes } = require('../main/routes/printers');
const { printJobRoutes } = require('../main/routes/print-jobs');
const { enqueueKitchen } = require('../main/printers/job-intents');
const { insertJob, jobById } = require('../main/printers/job-store');
let actor = 'owner';
let claimedRole: string | null = null;
const app = express();
app.use(express.json());
app.use((req: any, res: any, next: any) => {
  req.user = { userId: actor, role: claimedRole ?? actor };
  next();
});
app.use('/assignments', printerAssignmentRoutes);
app.use('/printers', printerRoutes);
app.use('/jobs', printJobRoutes);
app.use('/stations', require('../main/routes/kitchen-stations').kitchenStationRoutes);
for (const role of ['owner', 'manager', 'cashier', 'server'])
  db.prepare('INSERT INTO users(id,name,email,password,role,is_active) VALUES(?,?,?,?,?,1)').run(
    role,
    role,
    role + '@test.local',
    'unused',
    role,
  );
for (const [key, value] of Object.entries({
  country: 'EG',
  currency: 'EGP',
  timezone: 'Africa/Cairo',
  language: 'en',
  kot_printing_enabled: 'true',
  cash_drawer_pulse_enabled: 'true',
}))
  db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(key, value);
for (const id of ['receipt', 'juice', 'dessert']) {
  db.prepare(
    "INSERT INTO printers(id,name,connection_type,is_default,profile_id) VALUES(?,?,'usb',?,'escpos-impact-76')",
  ).run(id, id + ' queue', id === 'receipt' ? 1 : 0);
  detected.push({
    name: id + ' queue',
    model: 'ESC/POS',
    connectionType: 'usb',
    status: 'idle',
    isDefault: false,
    paperWidth: 'cols-42',
  });
}
for (const id of ['juice', 'dessert']) {
  db.prepare('INSERT INTO categories(id,name) VALUES(?,?)').run(id, id);
  db.prepare('INSERT INTO products(id,name,category_id,price) VALUES(?,?,?,10)').run(id, id, id);
  db.prepare(
    'INSERT INTO kitchen_stations(id,name,category_ids,printer_id,is_active) VALUES(?,?,?,?,1)',
  ).run(id, id, JSON.stringify([id]), id);
}
const body = () => ({
  tenant_id: require('../main/printers/job-store').businessScope(db),
  customer: { printerId: 'receipt' },
  stations: ['juice', 'dessert'].map((id) => ({ stationId: id, destination: { printerId: id } })),
});
let passed = 0;
async function check(name: string, fn: () => any) {
  actor = 'owner';
  claimedRole = null;
  detectFails = false;
  await fn();
  passed++;
  console.log('PASS ' + name);
}
async function run() {
  await check(
    'dynamic active destinations and configured-only versus refreshed status',
    async () => {
      let r = await request(app).get('/assignments');
      assert.equal(r.status, 200);
      assert(r.body.statuses.every((s: any) => s.state === 'configured'));
      r = await request(app).get('/assignments?refresh=1');
      assert.equal(r.body.stations.length, 2);
      assert(r.body.statuses.every((s: any) => s.state === 'available'));
      assert.equal(r.body.issues.length, 0);
    },
  );
  await check(
    'assignment save uses existing default/station fields with no migration',
    async () => {
      const b = body();
      b.stations.reverse();
      const r = await request(app).put('/assignments').send(b);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(db.prepare('SELECT id FROM printers WHERE is_default=1').get().id, 'receipt');
      assert.equal(
        db.prepare("SELECT printer_id FROM kitchen_stations WHERE id='juice'").get().printer_id,
        'juice',
      );
      assert.equal(getCurrentSchemaVersion(), 152);
    },
  );
  await check('a stale store scope cannot change assignments', async () => {
    const b = body();
    b.tenant_id = 'different-store';
    assert.equal((await request(app).put('/assignments').send(b)).status, 409);
  });
  await check('missing customer is rejected without partial changes', async () => {
    const b: any = body();
    b.customer = { printerId: '' };
    const r = await request(app).put('/assignments').send(b);
    assert.equal(r.status, 422);
    assert.equal(db.prepare('SELECT id FROM printers WHERE is_default=1').get().id, 'receipt');
  });
  await check('missing station assignment and stale/inactive IDs are rejected', async () => {
    const b: any = body();
    b.stations[0].destination = { printerId: '' };
    assert.equal((await request(app).put('/assignments').send(b)).status, 422);
    b.stations = [];
    assert.equal((await request(app).put('/assignments').send(b)).status, 409);
  });
  await check(
    'receipt/kitchen physical overlap through different registered IDs is rejected',
    async () => {
      db.prepare(
        "INSERT INTO printers(id,name,connection_type) VALUES('alias','RECEIPT QUEUE','usb')",
      ).run();
      const b = body();
      b.stations[0].destination.printerId = 'alias';
      assert.equal((await request(app).put('/assignments').send(b)).status, 422);
      assert.equal(
        db.prepare("SELECT printer_id FROM kitchen_stations WHERE id='juice'").get().printer_id,
        'juice',
      );
      db.prepare("DELETE FROM printers WHERE id='alias'").run();
    },
  );
  await check('explicit kitchen sharing is visible as a warning', async () => {
    const b = body();
    b.stations[1].destination.printerId = 'juice';
    const r = await request(app).put('/assignments').send(b);
    assert.equal(r.status, 200);
    assert(r.body.issues.some((i: any) => i.code === 'sharedKitchen'));
    await request(app).put('/assignments').send(body());
  });
  await check('different Windows queue names on one physical port are detected', async () => {
    detected[0].portName = 'USB001';
    detected[1].portName = 'USB001';
    const r = await request(app).put('/assignments').send(body());
    assert.equal(r.status, 422);
    assert(r.body.issues.some((i: any) => i.code === 'receiptKitchenOverlap'));
    delete detected[0].portName;
    delete detected[1].portName;
  });
  await check(
    'Windows TCP queue aliases are compared with registered direct TCP destinations',
    async () => {
      detected[1].ipAddress = '192.168.50.40';
      detected[1].port = 9100;
      db.prepare(
        "INSERT INTO printers(id,name,connection_type,ip_address,port) VALUES('tcp-alias','Direct TCP','network','192.168.50.40',9100)",
      ).run();
      const b = body();
      b.customer.printerId = 'tcp-alias';
      assert.equal((await request(app).put('/assignments').send(b)).status, 422);
      delete detected[1].ipAddress;
      delete detected[1].port;
      db.prepare("DELETE FROM printers WHERE id='tcp-alias'").run();
    },
  );
  await check(
    'unassigned category rejects the whole save and retains immediate-parent/catch-all behavior',
    async () => {
      db.prepare("INSERT INTO categories(id,name) VALUES('other','Other')").run();
      db.prepare(
        "INSERT INTO products(id,name,category_id,price) VALUES('other','Other','other',10)",
      ).run();
      const r = await request(app).put('/assignments').send(body());
      assert.equal(r.status, 422);
      assert(r.body.issues.some((i: any) => i.code === 'unassignedCategory'));
      db.prepare(
        "INSERT INTO kitchen_stations(id,name,printer_id,category_ids,is_active) VALUES('all','Catch all','dessert','[]',1)",
      ).run();
      assert(
        !(await request(app).get('/assignments')).body.issues.some(
          (i: any) => i.code === 'unassignedCategory',
        ),
      );
      db.prepare("DELETE FROM kitchen_stations WHERE id='all'").run();
      db.prepare("UPDATE products SET requires_kitchen=0 WHERE id='other'").run();
      assert(
        !(await request(app).get('/assignments')).body.issues.some(
          (i: any) => i.code === 'unassignedCategory',
        ),
      );
    },
  );
  await check(
    'offline, missing and failed detection remain distinct and never select another queue',
    async () => {
      detected[1].status = 'offline';
      let r = await request(app).get('/assignments?refresh=1');
      assert.equal(r.body.statuses.find((s: any) => s.printer_id === 'juice').state, 'offline');
      const q = detected.pop();
      r = await request(app).get('/assignments?refresh=1');
      assert.equal(
        r.body.statuses.find((s: any) => s.printer_id === 'dessert').state,
        'unavailable',
      );
      assert.equal((await request(app).put('/assignments').send(body())).status, 422);
      detected.push(q);
      detectFails = true;
      r = await request(app).get('/assignments?refresh=1');
      assert(r.body.statuses.every((s: any) => s.state === 'unknown'));
      detected[1].status = 'idle';
    },
  );
  await check(
    'detected Windows selection registers the exact queue once and assigns its stable ID',
    async () => {
      detected.push({
        name: 'New Windows queue',
        model: 'ESC/POS',
        status: 'idle',
        paperWidth: 'cols-42',
      });
      const b: any = body();
      b.stations[1].destination = { windowsQueue: 'New Windows queue' };
      const a = await request(app).put('/assignments').send(b);
      assert.equal(a.status, 200, JSON.stringify(a.body));
      const id = a.body.stations.find((s: any) => s.id === 'dessert').printer_id;
      assert.equal(
        db.prepare('SELECT name FROM printers WHERE id=?').get(id).name,
        'New Windows queue',
      );
      const r = await request(app).put('/assignments').send(b);
      assert.equal(r.body.stations.find((s: any) => s.id === 'dessert').printer_id, id);
      await request(app).put('/assignments').send(body());
    },
  );
  await check(
    'unauthorized cashier cannot assign, alter legacy defaults, or list owner activity',
    async () => {
      actor = 'cashier';
      assert.equal((await request(app).put('/assignments').send(body())).status, 403);
      assert.equal((await request(app).post('/printers/juice/set-default')).status, 403);
      assert.equal((await request(app).get('/jobs?view=activity')).status, 403);
    },
  );
  await check(
    'delegation and stale role claims cannot bypass printer administrator policy',
    async () => {
      actor = 'cashier';
      claimedRole = 'owner';
      for (const permission of ['printers.manage', 'kitchen.stations.manage']) {
        db.prepare(
          "INSERT INTO user_permission_overrides(user_id,permission_id,effect,updated_by,created_at,updated_at) VALUES('cashier',?,'allow','owner',datetime('now'),datetime('now'))",
        ).run(permission);
      }
      try {
        assert.equal((await request(app).put('/assignments').send(body())).status, 403);
        assert.equal((await request(app).post('/printers/juice/set-default')).status, 403);
        assert.equal(
          (await request(app).post('/stations').send({ name: 'Denied', category_ids: [] })).status,
          403,
        );
      } finally {
        db.prepare("DELETE FROM user_permission_overrides WHERE user_id = 'cashier'").run();
      }
    },
  );
  await check(
    'printer administrators must remain active and retain their permissions',
    async () => {
      db.prepare("UPDATE users SET is_active = 0 WHERE id = 'owner'").run();
      try {
        assert.equal((await request(app).get('/assignments')).status, 403);
      } finally {
        db.prepare("UPDATE users SET is_active = 1 WHERE id = 'owner'").run();
      }
      actor = 'manager';
      assert.equal((await request(app).get('/assignments')).status, 200);
      db.prepare(
        "INSERT INTO user_permission_overrides(user_id,permission_id,effect,updated_by,created_at,updated_at) VALUES('manager','printers.manage','deny','owner',datetime('now'),datetime('now'))",
      ).run();
      try {
        assert.equal((await request(app).get('/assignments')).status, 403);
      } finally {
        db.prepare("DELETE FROM user_permission_overrides WHERE user_id = 'manager'").run();
      }
    },
  );
  await check('changing configuration does not redirect already queued snapshots', async () => {
    const id = Number(
      db
        .prepare(
          "INSERT INTO orders(order_number,type,status,total,release_status) VALUES('QUEUE-1','takeaway','pending',10,'released')",
        )
        .run().lastInsertRowid,
    );
    db.prepare(
      "INSERT INTO order_items(order_id,product_id,product_name,unit_price,quantity,subtotal,total,status) VALUES(?,'juice','juice',10,1,10,10,'pending')",
    ).run(id);
    const [job] = enqueueKitchen(db, id);
    const original = job.printer_json;
    const b = body();
    b.stations[0].destination.printerId = 'dessert';
    const r = await request(app).put('/assignments').send(b);
    assert.equal(r.status, 200);
    assert.equal(jobById(db, job.id).printer_json, original);
    await request(app).put('/assignments').send(body());
  });
  await check('individual explicit test sends ESC/POS without a drawer pulse', async () => {
    const r = await request(app).post('/printers/receipt/test');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(printBytes.length, 1);
    assert(!printBytes[0].includes(Buffer.from([0x1b, 0x70])));
  });
  await check(
    'activity includes submissions without claiming paper output and cashier feed stays failure-only',
    async () => {
      const job = insertJob(db, {
        key: 'submitted',
        operationId: 'submitted',
        snapshot: {
          kind: 'receipt',
          order: { id: 1, order_number: 'TEST' },
          bill: { id: 1, bill_number: 'INV-TEST' },
          settings: {},
        },
      });
      db.prepare("UPDATE print_jobs SET status='submitted' WHERE id=?").run(job.id);
      let r = await request(app).get('/jobs?view=activity');
      assert(r.body.jobs.some((j: any) => j.id === job.id && j.status === 'submitted'));
      assert(!('snapshot_json' in r.body.jobs[0]));
      actor = 'cashier';
      r = await request(app).get('/jobs');
      assert(!r.body.jobs.some((j: any) => j.status === 'submitted'));
    },
  );
  await check('settings persist across close and reopen', async () => {
    closeDatabase();
    initDatabase();
    db = getDatabase();
    const r = await request(app).get('/assignments');
    assert.equal(r.body.customerPrinterId, 'receipt');
    assert.equal(r.body.stations.find((s: any) => s.id === 'juice').printer_id, 'juice');
  });
  console.log('Printer assignments: ' + passed + '/' + passed + ' cases passed, 0 failed');
}
run()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => {
    closeDatabase();
    Module._load = originalLoad;
  });
