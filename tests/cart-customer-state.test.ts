/**
 * Verifies cart store customer consistency across setCustomerId, loadItems, and async hydration.
 */

import assert from 'node:assert/strict';
import path from 'node:path';

const ROOT = path.join(__dirname, '..');
const Module = require('module');
const frontendRequire = Module.createRequire(path.join(ROOT, 'frontend/package.json'));
const moduleApi = require('module') as {
  _resolveFilename: (...args: any[]) => string;
};
const originalResolveFilename = moduleApi._resolveFilename;
const zustandPath = frontendRequire.resolve('zustand');
moduleApi._resolveFilename = function (
  request: string,
  parent: any,
  isMain: boolean,
  options?: any,
) {
  const resolvedRequest =
    request === 'zustand'
      ? zustandPath
      : request.startsWith('@/')
        ? path.resolve(ROOT, 'frontend/src', request.slice(2))
        : request;
  return originalResolveFilename.call(this, resolvedRequest, parent, isMain, options);
};

const { useCartStore } = require('../frontend/src/store/cart');
const {
  buildCartFingerprintFromState,
  getDeliveryOrderChargeField,
  getDeliveryOrderContactFields,
  parseDeliveryChargeInput,
  resolveEffectiveDeliveryContact,
} = require('../frontend/src/lib/order-attempt');
const cart = () => useCartStore.getState();

const customerA = {
  id: 'cust-a',
  name: 'Alice',
  phone: '+15550001111',
  email: null,
  loyalty_points: 10,
  total_orders: 1,
  total_spent: 25,
  created_at: '',
  address: '10 Main Street',
};

cart().clearCart();
cart().setCustomer(customerA);
assert.equal(cart().customerId, 'cust-a');
assert.equal(cart().customer?.id, 'cust-a');

cart().setCustomerId('cust-a');
assert.equal(cart().customer?.id, 'cust-a', 'setting the same customerId preserves customer');

cart().setCustomerId('cust-b');
assert.equal(cart().customerId, 'cust-b');
assert.equal(cart().customer, null, 'setting a different customerId clears stale customer');

cart().setCustomer(customerA);
cart().setCustomerId(null);
assert.equal(cart().customerId, null);
assert.equal(cart().customer, null, 'clearing customerId also clears customer');

cart().setCustomer(customerA);
cart().loadItems([], 'tbl-h1', 'cust-b', 1, '', 'ho-cust-b');
assert.equal(cart().customerId, 'cust-b');
assert.equal(cart().customer, null, 'loadItems with a different customerId clears stale customer');

cart().setCustomer(customerA);
cart().loadItems([], 'tbl-h2', null, 1, '', 'ho-cust-none');
assert.equal(cart().customerId, null);
assert.equal(cart().customer, null, 'loadItems with null customerId clears stale customer');

cart().setCustomer(customerA);
cart().loadItems([], 'tbl-h3', 'cust-a', 1, '', 'ho-cust-a');
assert.equal(
  cart().customer?.id,
  'cust-a',
  'loadItems with matching customerId preserves customer',
);

const customerB = {
  id: 'cust-b',
  name: 'Bob',
  phone: '+15550002222',
  email: null,
  loyalty_points: 5,
  total_orders: 2,
  total_spent: 40,
  created_at: '',
  address: '20 Oak Road',
};

cart().clearCart();
cart().setOrderType('delivery');
cart().setCustomer(customerA);
assert.equal(cart().customerId, 'cust-a', 'selecting an existing customer links the cart');
assert.equal(cart().deliveryAddress, '10 Main Street', 'selection fills the delivery address');
assert.equal(cart().deliveryPhone, customerA.phone, 'selection fills the delivery phone');
assert.equal(cart().deliveryDetailsOverrideEnabled, false, 'profile contact starts read-only');

cart().setDeliveryDetailsOverrideEnabled(true);
assert.equal(
  cart().deliveryAddress,
  customerA.address,
  'enabling edits starts with profile address',
);
assert.equal(cart().deliveryPhone, customerA.phone, 'enabling edits starts with profile phone');
cart().setDeliveryAddress('Temporary address');
cart().setDeliveryPhone('Temporary phone');
assert.deepEqual(getDeliveryOrderContactFields(cart()), {
  delivery_address: 'Temporary address',
  delivery_phone: 'Temporary phone',
});
assert.equal(customerA.address, '10 Main Street', 'editing does not mutate the profile address');
assert.equal(customerA.phone, '+15550001111', 'editing does not mutate the profile phone');

cart().setDeliveryDetailsOverrideEnabled(false);
assert.deepEqual(resolveEffectiveDeliveryContact(cart()), {
  address: customerA.address,
  phone: customerA.phone,
});
assert.deepEqual(getDeliveryOrderContactFields(cart()), {});

cart().clearCart();
cart().setCustomer(customerA);
cart().setOrderType('delivery');
assert.equal(
  cart().deliveryAddress,
  '10 Main Street',
  'selecting a delivery type after a customer fills its address',
);
assert.equal(
  cart().deliveryPhone,
  customerA.phone,
  'selecting a delivery type after a customer fills its phone',
);

cart().clearCart();
cart().setOrderType('delivery');
cart().loadItems([], null, 'cust-a', 1);
cart().hydrateCustomer('cust-a', customerA);
assert.equal(
  cart().deliveryAddress,
  '10 Main Street',
  'hydrating a linked delivery customer fills the active address',
);
assert.equal(
  cart().deliveryPhone,
  customerA.phone,
  'hydrating a linked delivery customer fills the active phone',
);

cart().setDeliveryAddress('One-time address');
cart().setDeliveryPhone('One-time phone');
cart().setCustomer({ ...customerA, name: 'Updated Alice' });
assert.equal(
  cart().deliveryAddress,
  'One-time address',
  'updating the same selected profile keeps the order address override',
);
assert.equal(
  cart().deliveryPhone,
  'One-time phone',
  'updating the same selected profile keeps the order phone override',
);
cart().setCustomer(null);
assert.equal(cart().deliveryAddress, 'One-time address', 'clearing a customer keeps overrides');
assert.equal(cart().deliveryPhone, 'One-time phone', 'clearing a customer keeps phone override');

cart().clearCart();
cart().loadItems([], 'tbl-hydrate', 'cust-a', 1, '', 'ho-hydrate');
assert.equal(cart().customerId, 'cust-a');
assert.equal(cart().customer, null);
cart().hydrateCustomer('cust-a', customerA);
assert.equal(
  cart().customer?.id,
  'cust-a',
  'hydrateCustomer populates customer when customerId still matches',
);

// Stale lookup resolving after switching customer must not overwrite the newer selection.
cart().clearCart();
cart().loadItems([], 'tbl-race', 'cust-a', 1, '', 'ho-race');
cart().setCustomer(customerB);
cart().hydrateCustomer('cust-a', customerA);
assert.equal(cart().customerId, 'cust-b', 'stale lookup does not overwrite newer customerId');
assert.equal(cart().customer?.id, 'cust-b', 'stale lookup does not overwrite newer customer');

// Stale lookup resolving after clearing the cart must not re-attach an old customer.
cart().clearCart();
cart().loadItems([], 'tbl-clear', 'cust-a', 1, '', 'ho-clear');
cart().clearCart();
cart().hydrateCustomer('cust-a', customerA);
assert.equal(cart().customerId, null, 'stale lookup after clearCart keeps customerId null');
assert.equal(cart().customer, null, 'stale lookup after clearCart keeps customer null');

// Stale lookup resolving after loading a held order with a different customerId must be ignored.
cart().clearCart();
cart().loadItems([], 'tbl-swap-1', 'cust-a', 1, '', 'ho-swap-1');
cart().loadItems([], 'tbl-swap-2', 'cust-b', 1, '', 'ho-swap-2');
cart().hydrateCustomer('cust-a', customerA);
assert.equal(cart().customerId, 'cust-b', 'stale lookup does not clobber swapped held customerId');
assert.equal(cart().customer, null, 'stale lookup does not attach mismatched customer object');

cart().clearCart();

// Per-order delivery fee state, parsing, payload gating, and cart fingerprint invalidation.
assert.deepEqual(parseDeliveryChargeInput(''), { value: 0, valid: true });
assert.deepEqual(parseDeliveryChargeInput('15.50'), { value: 15.5, valid: true });
assert.deepEqual(parseDeliveryChargeInput('-5'), { value: 0, valid: false });
assert.deepEqual(parseDeliveryChargeInput('abc'), { value: 0, valid: false });
assert.deepEqual(getDeliveryOrderChargeField({ orderType: 'delivery', deliveryCharge: '12.5' }), {
  delivery_charge: 12.5,
});
assert.deepEqual(
  getDeliveryOrderChargeField({ orderType: 'takeaway', deliveryCharge: '12.5' }),
  {},
);
assert.deepEqual(getDeliveryOrderChargeField({ orderType: 'delivery', deliveryCharge: '0' }), {});

cart().setOrderType('delivery');
cart().setDeliveryCharge('18.25');
assert.equal(cart().deliveryCharge, '18.25', 'deliveryCharge persists on delivery cart');
const fpA = buildCartFingerprintFromState(cart());
cart().setDeliveryCharge('20.00');
const fpB = buildCartFingerprintFromState(cart());
assert.notEqual(fpA, fpB, 'changing deliveryCharge changes the order attempt fingerprint');
cart().setOrderType('delivery');
assert.equal(cart().deliveryCharge, '20.00', 're-selecting delivery keeps deliveryCharge');
cart().setOrderType('takeaway');
assert.equal(cart().deliveryCharge, '', 'switching away from delivery clears deliveryCharge');

cart().clearCart();
console.log('✓ cart customer state consistency checks passed');
