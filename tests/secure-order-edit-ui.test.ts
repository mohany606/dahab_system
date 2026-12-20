/**
 * Frontend secure-order-edit payload and draft identity characterization.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/secure-order-edit-ui.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-secure-order-edit-ui-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const {
  buildSecureOrderEditPayload,
} = require('../frontend/src/lib/secure-order-edit');
const {
  assertEqualOrThrow,
  assertOrThrow,
} = require('./helpers/test-setup');

async function main() {
  const payload = buildSecureOrderEditPayload(
    'owner-token',
    [
      { id: 101, productId: 'prod-a', quantity: 3, specialInstructions: null },
      { id: 102, productId: 'prod-b', quantity: 1, specialInstructions: 'No onion', removed: true },
      { id: 103, productId: 'prod-c', quantity: 2, specialInstructions: 'Extra hot' },
    ],
    [
      {
        productId: 'prod-d',
        quantity: 2,
        specialInstructions: 'Table 2',
        variantId: 'variant-d',
        addons: [{ id: 'addon-d', quantity: 1 }],
      },
    ],
  );

  assertEqualOrThrow(payload.authorization, 'owner-token', 'authorization is preserved');
  assertEqualOrThrow(payload.items.length, 3, 'removed item is omitted and new item is included');
  assertEqualOrThrow(payload.items[0].id, '101', 'existing item ID is submitted');
  assertEqualOrThrow(payload.items[0].quantity, 3, 'quantity is submitted for existing item');
  assertOrThrow(
    !('product_id' in payload.items[0]),
    'existing item is not identified using product_id',
  );
  assertOrThrow(
    payload.items.some((item: any) => item.product_id === 'prod-d'),
    'new item uses product_id',
  );
  assertOrThrow(
    !payload.items.some((item: any) => String(item.id) === '102'),
    'removed existing item is not submitted',
  );
  assertEqualOrThrow(
    payload.items[2].variant_id,
    'variant-d',
    'new item variant is preserved',
  );
  assertEqualOrThrow(
    payload.items[2].special_instructions,
    'Table 2',
    'new item notes are preserved',
  );

  console.log('Secure order edit UI payload tests passed.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
