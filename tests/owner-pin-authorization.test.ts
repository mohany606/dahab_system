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
  OWNER_PIN_AUTHORIZATION_TTL_MS,
} = require('../main/services/owner-pin-authorization');
const { resetPinRateLimitForTests } = require('../main/middleware/security');
const { getJWTSecret } = require('../main/routes/auth');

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
      ['authorization', 'expiresAt'],
      'the response does not expose the PIN',
    );

    assert.equal((await authorize('9999')).status, 403, 'incorrect PIN is rejected');
    assert.equal((await authorize('2222')).status, 403, 'Manager PIN is rejected');
    assert.equal((await authorize('3333')).status, 403, 'Cashier PIN is rejected');
    assert.equal((await authorize('4444')).status, 403, 'inactive Owner PIN is rejected');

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
