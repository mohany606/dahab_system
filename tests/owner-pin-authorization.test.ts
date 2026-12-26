import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-owner-pin-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return {
      app: {
        isPackaged: true,
        getPath: () => testDir,
        getVersion: () => 'test',
      },
    };
  }
  return originalLoad.apply(this, arguments as any);
};

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { initTestDb, createApp, closeDatabase, now } = require('./helpers/test-setup');
const { ownerPinRoutes } = require('../main/routes/owner-pin');
const {
  createOwnerPinAuthorization,
  consumeOwnerPinAuthorization,
  validateOwnerPinAuthorization,
  bindOwnerPinAuthorization,
  OWNER_PIN_AUTHORIZATION_TTL_MS,
} = require('../main/services/owner-pin-authorization');
const { resetPinRateLimitForTests } = require('../main/middleware/security');
const { getJWTSecret } = require('../main/routes/auth');
const { constructInvoiceNumber, getCurrentInvoiceSequenceContext } = require('../main/db');

function authFor(userId: string, role: string, sessionId: string) {
  const token = jwt.sign({ userId, role, jti: sessionId }, getJWTSecret(), { expiresIn: '1h' });
  return { Authorization: `Bearer ${token}` };
}

async function run() {
  try {
    const db = initTestDb();
    resetPinRateLimitForTests();
    for (const user of [
      { id: 'owner-active', name: 'Owner', role: 'owner', pin: '1234', active: 1 },
      { id: 'owner-six-digit', name: 'Owner Six', role: 'owner', pin: '654321', active: 1 },
      { id: 'owner-inactive', name: 'Inactive Owner', role: 'owner', pin: '4444', active: 0 },
      { id: 'manager', name: 'Manager', role: 'manager', pin: '2222', active: 1 },
      { id: 'cashier', name: 'Cashier', role: 'cashier', pin: '3333', active: 1 },
      { id: 'current-cashier', name: 'Current Cashier', role: 'cashier', pin: null, active: 1 },
      { id: 'other-cashier', name: 'Other Cashier', role: 'cashier', pin: null, active: 1 },
    ]) {
      db.prepare(`
        INSERT INTO users (id, name, email, password, role, pin_hash, is_active, created_at, updated_at)
        VALUES (?, ?, ?, 'test-password', ?, ?, ?, ?, ?)
      `).run(
        user.id,
        user.name,
        `${user.id}@test.local`,
        user.role,
        user.pin ? bcrypt.hashSync(user.pin, 4) : null,
        user.active,
        now(),
        now(),
      );
    }

    db.prepare(`
      INSERT OR REPLACE INTO settings (key, value, updated_at)
      VALUES ('business_day_start_time', '08:00', ?)
    `).run(now());
    assert.equal(
      getCurrentInvoiceSequenceContext(db, new Date('2026-12-20T01:30:00.000Z')).todayDate,
      '2026-12-19',
      'business date remains previous day before the configured start time',
    );
    assert.equal(
      getCurrentInvoiceSequenceContext(db, new Date('2026-12-20T02:30:00.000Z')).todayDate,
      '2026-12-20',
      'business date advances at the configured start time',
    );

    const lookupOrder = db
      .prepare(`
      INSERT INTO orders (order_number, user_id, status, subtotal, discount_amount, tax_amount, total, created_at, updated_at)
      VALUES (?, ?, 'pending', 200, 20, 0, 180, ?, ?)
    `)
      .run('ORD-LOOKUP-0001', 'current-cashier', now(), now());
    const lookupOrderId = Number(lookupOrder.lastInsertRowid);
    db.prepare(`
      INSERT INTO order_items (
        order_id, product_id, product_name, unit_price, quantity,
        inventory_deducted_quantity, subtotal, total, status, created_at, updated_at
      ) VALUES (?, 'lookup-product', 'Lookup Coffee', 100, 2, 0, 200, 200, 'pending', ?, ?)
    `).run(lookupOrderId, now(), now());
    db.prepare(`
      INSERT INTO bills (
        bill_number, order_id, subtotal, discount_amount, tax_amount, total,
        paid_amount, balance, payment_status, created_at, updated_at
      ) VALUES (?, ?, 200, 20, 0, 180, 180, 0, 'paid', ?, ?)
    `).run(constructInvoiceNumber(1, db).completeInvoiceNumber, lookupOrderId, now(), now());

    const cancelledOrder = db
      .prepare(`
      INSERT INTO orders (order_number, user_id, status, subtotal, total, created_at, updated_at)
      VALUES ('ORD-CANCELLED-0001', 'current-cashier', 'cancelled', 50, 50, ?, ?)
    `)
      .run(now(), now());
    db.prepare(`
      INSERT INTO bills (
        bill_number, order_id, subtotal, total, paid_amount, balance, payment_status, created_at, updated_at
      ) VALUES (?, ?, 50, 50, 50, 0, 'paid', ?, ?)
    `).run(
      constructInvoiceNumber(2, db).completeInvoiceNumber,
      cancelledOrder.lastInsertRowid,
      now(),
      now(),
    );

    const ambiguousOrder = db
      .prepare(`
      INSERT INTO orders (order_number, user_id, status, subtotal, total, created_at, updated_at)
      VALUES ('ORD-AMBIGUOUS-0001', 'current-cashier', 'pending', 25, 25, ?, ?)
    `)
      .run(now(), now());
    db.prepare(`
      INSERT INTO bills (
        bill_number, order_id, subtotal, total, paid_amount, balance, payment_status, created_at, updated_at
      ) VALUES (?, ?, 25, 25, 0, 25, 'unpaid', ?, ?)
    `).run(
      constructInvoiceNumber(3, db).completeInvoiceNumber,
      ambiguousOrder.lastInsertRowid,
      now(),
      now(),
    );
    db.prepare('INSERT INTO retired_bill_numbers (bill_number) VALUES (?)').run(
      constructInvoiceNumber(3, db).completeInvoiceNumber,
    );

    const previousInvoice = constructInvoiceNumber(
      1,
      db,
      new Date(Date.now() - 24 * 60 * 60 * 1000),
    ).completeInvoiceNumber;
    if (previousInvoice !== constructInvoiceNumber(1, db).completeInvoiceNumber) {
      const previousOrder = db
        .prepare(`
        INSERT INTO orders (order_number, user_id, status, subtotal, total, created_at, updated_at)
        VALUES ('ORD-PREVIOUS-DATE-0001', 'current-cashier', 'pending', 10, 10, ?, ?)
      `)
        .run(
          new Date(Date.now() - 24 * 60 * 60 * 1000)
            .toISOString()
            .replace('T', ' ')
            .replace(/\.\d{3}Z$/, ''),
          new Date(Date.now() - 24 * 60 * 60 * 1000)
            .toISOString()
            .replace('T', ' ')
            .replace(/\.\d{3}Z$/, ''),
        );
      db.prepare(`
        INSERT INTO bills (
          bill_number, order_id, subtotal, total, paid_amount, balance, payment_status, created_at, updated_at
        ) VALUES (?, ?, 10, 10, 10, 0, 'paid', ?, ?)
      `).run(
        previousInvoice,
        previousOrder.lastInsertRowid,
        new Date(Date.now() - 24 * 60 * 60 * 1000)
          .toISOString()
          .replace('T', ' ')
          .replace(/\.\d{3}Z$/, ''),
        new Date(Date.now() - 24 * 60 * 60 * 1000)
          .toISOString()
          .replace('T', ' ')
          .replace(/\.\d{3}Z$/, ''),
      );
    }

    const app = createApp({ '/api/owner-pin': ownerPinRoutes });
    const cashierSession = 'cashier-session';
    const cashierAuth = authFor('current-cashier', 'cashier', cashierSession);
    const authorize = (pin: string, operation = 'test.operation', extra: object = {}) =>
      request(app)
        .post('/api/owner-pin/authorize')
        .set(cashierAuth)
        .send({ pin, operation, ...extra });

    const accepted = await authorize('1234');
    assert.equal(accepted.status, 200, 'active Owner PIN is accepted for the current cashier');
    assert.equal(typeof accepted.body.authorization, 'string');
    assert.equal(accepted.body.authorization.length, 43);
    assert.equal(typeof accepted.body.expiresAt, 'number');
    assert.equal(accepted.body.token, undefined, 'authorization does not replace the login token');
    assert.deepEqual(
      Object.keys(accepted.body).sort(),
      ['authorization', 'expiresAt', 'todayDate'],
      'the response does not expose the PIN',
    );

    const lookupAuthorization = (await authorize('1234', 'order.edit')).body
      .authorization as string;
    const lookupContext = {
      userId: 'current-cashier',
      sessionId: cashierSession,
      operation: 'order.edit',
    };
    assert.deepEqual(
      validateOwnerPinAuthorization(lookupAuthorization, lookupContext),
      { ownerId: 'owner-active' },
      'invoice lookup validates authorization without consuming it',
    );

    const validLookup = await request(app)
      .post('/api/owner-pin/lookup-invoice')
      .set(cashierAuth)
      .send({
        authorization: lookupAuthorization,
        sequenceNumber: '1',
        operation: 'order.edit',
      });
    assert.equal(
      validLookup.status,
      200,
      `exact receipt invoice number retrieves the order: ${JSON.stringify(validLookup.body)}`,
    );
    assert.equal(
      validLookup.body.invoiceNumber,
      constructInvoiceNumber(1, db).completeInvoiceNumber,
      'lookup returns the complete padded invoice number',
    );
    assert.equal(validLookup.body.order.status, 'pending');
    assert.equal(validLookup.body.order.items[0].name, 'Lookup Coffee');
    assert.equal(validLookup.body.order.items[0].quantity, 2);
    assert.equal(validLookup.body.bill.total, 180);
    assert.equal(validLookup.body.bill.discountAmount, 20);
    assert.equal(validLookup.body.bill.paymentStatus, 'paid');
    assert.deepEqual(
      validateOwnerPinAuthorization(lookupAuthorization, lookupContext),
      { ownerId: 'owner-active', orderId: String(lookupOrderId) },
      'successful read-only lookup binds authorization to the selected order',
    );
    assert.deepEqual(
      bindOwnerPinAuthorization(lookupAuthorization, lookupContext, String(lookupOrderId)),
      { ownerId: 'owner-active', orderId: String(lookupOrderId) },
      'same-order binding remains valid',
    );
    assert.equal(
      bindOwnerPinAuthorization(lookupAuthorization, lookupContext, '999999'),
      null,
      'bound authorization cannot be redirected to another order',
    );

    assert.equal(
      (
        await request(app).post('/api/owner-pin/lookup-invoice').send({
          authorization: lookupAuthorization,
          sequenceNumber: '1',
          operation: 'order.edit',
        })
      ).status,
      401,
      'unauthorized lookup is rejected',
    );
    assert.equal(
      (
        await request(app).post('/api/owner-pin/lookup-invoice').set(cashierAuth).send({
          authorization: 'invalid',
          sequenceNumber: '1',
          operation: 'order.edit',
        })
      ).status,
      403,
      'invalid temporary authorization is rejected',
    );
    assert.equal(
      (
        await request(app).post('/api/owner-pin/lookup-invoice').set(cashierAuth).send({
          authorization: lookupAuthorization,
          sequenceNumber: '9999',
          operation: 'order.edit',
        })
      ).status,
      404,
      'missing invoice is rejected',
    );
    for (const sequenceNumber of ['15', '120', '0005']) {
      assert.equal(
        (
          await request(app).post('/api/owner-pin/lookup-invoice').set(cashierAuth).send({
            authorization: lookupAuthorization,
            sequenceNumber,
            operation: 'order.edit',
          })
        ).status,
        404,
        `missing sequence ${sequenceNumber} is rejected clearly`,
      );
    }
    assert.equal(
      (
        await request(app).post('/api/owner-pin/lookup-invoice').set(cashierAuth).send({
          authorization: lookupAuthorization,
          sequenceNumber: '0',
          operation: 'order.edit',
        })
      ).status,
      400,
      'zero and non-positive sequences are rejected',
    );
    for (const sequenceNumber of ['-1', '1.5', 'abc', '']) {
      assert.equal(
        (
          await request(app).post('/api/owner-pin/lookup-invoice').set(cashierAuth).send({
            authorization: lookupAuthorization,
            sequenceNumber,
            operation: 'order.edit',
          })
        ).status,
        400,
        `invalid sequence ${JSON.stringify(sequenceNumber)} is rejected`,
      );
    }
    assert.equal(
      (
        await request(app).post('/api/owner-pin/lookup-invoice').set(cashierAuth).send({
          authorization: lookupAuthorization,
          sequenceNumber: '2',
          operation: 'order.edit',
        })
      ).status,
      409,
      'cancelled invoice returns a clear conflict',
    );
    assert.equal(
      (
        await request(app).post('/api/owner-pin/lookup-invoice').set(cashierAuth).send({
          authorization: lookupAuthorization,
          sequenceNumber: '3',
          operation: 'order.edit',
        })
      ).status,
      409,
      'ambiguous invoice is handled safely',
    );

    assert.equal((await authorize('9999')).status, 403, 'incorrect PIN is rejected');
    assert.equal((await authorize('2222')).status, 403, 'Manager PIN is rejected');
    assert.equal((await authorize('3333')).status, 403, 'Cashier PIN is rejected');
    assert.equal((await authorize('4444')).status, 403, 'inactive Owner PIN is rejected');

    // A valid PIN (including 6-digit Owner PIN) clears prior failures, and >10 consecutive
    // valid Owner PIN authorizations do not trigger 429 rate-limit lockout.
    const sixDigitAccepted = await authorize('654321', 'order.cancel');
    assert.equal(sixDigitAccepted.status, 200, '6-digit active Owner PIN is accepted');
    for (let i = 0; i < 12; i++) {
      const repeatedValid = await authorize('1234', 'order.cancel');
      assert.equal(
        repeatedValid.status,
        200,
        `repeated valid Owner PIN authorization #${i + 1} is not rate-limited`,
      );
    }

    // 5 consecutive invalid PIN attempts still trigger 429 lockout (brute-force protection intact).
    resetPinRateLimitForTests();
    for (let i = 0; i < 4; i++) {
      assert.equal((await authorize('9999')).status, 403, `failed attempt #${i + 1} returns 403`);
    }
    assert.equal((await authorize('9999')).status, 429, '5th failed attempt locks out with 429');
    assert.equal(
      (await authorize('1234')).status,
      429,
      'locked-out IP stays blocked with 429 even on valid PIN until window expires',
    );
    resetPinRateLimitForTests();

    const authorizationContext = {
      userId: 'current-cashier',
      sessionId: cashierSession,
      operation: 'test.operation',
    };
    const token = accepted.body.authorization as string;
    assert.equal(
      consumeOwnerPinAuthorization(token, { ...authorizationContext, userId: 'other-cashier' }),
      null,
      'authorization cannot be used by another user',
    );
    assert.equal(
      consumeOwnerPinAuthorization(token, {
        ...authorizationContext,
        sessionId: 'another-session',
      }),
      null,
      'authorization cannot be used by another session',
    );
    assert.equal(
      consumeOwnerPinAuthorization(token, {
        ...authorizationContext,
        operation: 'other.operation',
      }),
      null,
      'authorization cannot be used for another operation',
    );
    assert.deepEqual(
      consumeOwnerPinAuthorization(token, { ...authorizationContext, orderId: 'order-17' }),
      { ownerId: 'owner-active', orderId: 'order-17' },
      'unbound authorization can bind to the selected order when consumed',
    );
    assert.equal(
      consumeOwnerPinAuthorization(token, { ...authorizationContext, orderId: 'order-17' }),
      null,
      'consumed authorization cannot be reused',
    );

    const boundToken = createOwnerPinAuthorization(
      { ...authorizationContext, orderId: 'order-18' },
      'owner-active',
    ).token;
    assert.equal(
      consumeOwnerPinAuthorization(boundToken, { ...authorizationContext, orderId: 'order-19' }),
      null,
      'order-bound authorization cannot be redirected to another order',
    );
    assert.deepEqual(
      consumeOwnerPinAuthorization(boundToken, { ...authorizationContext, orderId: 'order-18' }),
      { ownerId: 'owner-active', orderId: 'order-18' },
    );

    const originalNow = Date.now;
    assert.equal(OWNER_PIN_AUTHORIZATION_TTL_MS, 5 * 60 * 1000);
    const issuedAt = originalNow();
    try {
      Date.now = () => issuedAt;
      const nearExpiryGrant = createOwnerPinAuthorization(authorizationContext, 'owner-active');
      assert.equal(nearExpiryGrant.expiresAt, issuedAt + OWNER_PIN_AUTHORIZATION_TTL_MS);

      Date.now = () => issuedAt + OWNER_PIN_AUTHORIZATION_TTL_MS - 1;
      assert.deepEqual(
        consumeOwnerPinAuthorization(nearExpiryGrant.token, authorizationContext),
        { ownerId: 'owner-active' },
        'authorization remains valid until its expiry time',
      );

      const expiryStart = issuedAt + OWNER_PIN_AUTHORIZATION_TTL_MS + 1;
      Date.now = () => expiryStart;
      const expiredGrant = createOwnerPinAuthorization(authorizationContext, 'owner-active');
      Date.now = () => expiredGrant.expiresAt;
      assert.equal(
        consumeOwnerPinAuthorization(expiredGrant.token, authorizationContext),
        null,
        'authorization is rejected at its expiry time',
      );
    } finally {
      Date.now = originalNow;
    }

    console.log('Owner PIN authorization tests passed.');
  } finally {
    resetPinRateLimitForTests();
    closeDatabase();
    Module._load = originalLoad;
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
