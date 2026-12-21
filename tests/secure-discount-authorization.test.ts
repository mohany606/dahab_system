import * as assert from 'node:assert/strict';
import {
  consumeOwnerPinAuthorization,
  createOwnerPinAuthorization,
  validateOwnerPinAuthorization,
  OWNER_PIN_AUTHORIZATION_TTL_MS,
} from '../main/services/owner-pin-authorization';

const context = {
  userId: 'cashier-1',
  sessionId: 'session-1',
  operation: 'order.discount.apply',
  orderId: 'order-1',
};

function run(): void {
  const grant = createOwnerPinAuthorization(context, 'owner-1');
  assert.deepEqual(validateOwnerPinAuthorization(grant.token, context), { ownerId: 'owner-1', orderId: 'order-1' });
  assert.deepEqual(consumeOwnerPinAuthorization(grant.token, context), { ownerId: 'owner-1', orderId: 'order-1' });
  assert.equal(consumeOwnerPinAuthorization(grant.token, context), null, 'a grant cannot be reused');

  const wrongOperation = createOwnerPinAuthorization(context, 'owner-1');
  assert.equal(
    validateOwnerPinAuthorization(wrongOperation.token, { ...context, operation: 'bill.discount.apply' }),
    null,
    'a discount grant is operation-specific',
  );
  assert.equal(
    validateOwnerPinAuthorization(wrongOperation.token, { ...context, sessionId: 'other-session' }),
    null,
    'a grant cannot cross cashier sessions',
  );

  const expired = createOwnerPinAuthorization(context, 'owner-1');
  const originalNow = Date.now;
  Date.now = () => originalNow() + OWNER_PIN_AUTHORIZATION_TTL_MS + 1;
  try {
    assert.equal(
      validateOwnerPinAuthorization(expired.token, context),
      null,
      'expired grants are rejected',
    );
  } finally {
    Date.now = originalNow;
  }
  assert.equal(
    validateOwnerPinAuthorization(expired.token, { ...context, orderId: 'other-order' }),
    null,
    'an expired grant cannot authorize another order',
  );
  assert.equal(
    validateOwnerPinAuthorization('not-a-grant', context),
    null,
    'missing or expired/invalid grants are rejected without changing an order',
  );
}

run();
console.log('Secure discount authorization tests passed');
