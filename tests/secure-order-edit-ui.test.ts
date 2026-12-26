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
  buildPaidOrderEditPreviewPayload,
  buildPaidOrderEditCommitPayload,
  getPaidOrderAdjustmentMessage,
  isStalePaidOrderEditPreview,
  isSupportedSecureEditStatus,
  secureEditLineUnitTotal,
  secureEditLineVariantName,
  tryBeginSecureEditRequest,
  finishSecureEditRequest,
} = require('../frontend/src/lib/secure-order-edit');
const { assertEqualOrThrow, assertOrThrow } = require('./helpers/test-setup');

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
  assertEqualOrThrow(payload.items[2].variant_id, 'variant-d', 'new item variant is preserved');
  assertEqualOrThrow(
    payload.items[2].special_instructions,
    'Table 2',
    'new item notes are preserved',
  );

  const previewPayload = buildPaidOrderEditPreviewPayload(payload);
  assertEqualOrThrow(previewPayload.preview, true, 'paid edit requests backend preview');
  assertEqualOrThrow(previewPayload.items[0].id, '101', 'preview retains existing item IDs');
  const preview = {
    preview: true,
    orderId: 'order-1',
    invoiceNumber: 'INV-15',
    originalTotal: 200,
    updatedTotal: 250,
    adjustment: { type: 'collect', amount: 50, amountMinor: 5000, currency: 'EGP' },
    previewFingerprint: 'server-fingerprint',
  };
  const commitPayload = buildPaidOrderEditCommitPayload(payload, preview);
  assertEqualOrThrow(
    commitPayload.financial_confirmation.type,
    'collect',
    'commit confirms the backend adjustment type',
  );
  assertEqualOrThrow(
    commitPayload.financial_confirmation.amountMinor,
    5000,
    'commit uses the backend-calculated amount',
  );
  assertEqualOrThrow(
    commitPayload.financial_confirmation.previewFingerprint,
    'server-fingerprint',
    'commit binds confirmation to its backend preview',
  );
  const refundCommit = buildPaidOrderEditCommitPayload(payload, {
    ...preview,
    updatedTotal: 150,
    adjustment: { type: 'refund', amount: 50, amountMinor: 5000, currency: 'EGP' },
    previewFingerprint: 'refund-fingerprint',
  });
  assertEqualOrThrow(
    refundCommit.financial_confirmation.type,
    'refund',
    'cash refund requires explicit confirmation',
  );
  assertEqualOrThrow(
    refundCommit.financial_confirmation.previewFingerprint,
    'refund-fingerprint',
    'refund confirmation uses its own preview fingerprint',
  );
  const equalCommit = buildPaidOrderEditCommitPayload(payload, {
    ...preview,
    updatedTotal: 200,
    adjustment: { type: 'none', amount: 0, amountMinor: 0, currency: 'EGP' },
    previewFingerprint: 'equal-fingerprint',
  });
  assertEqualOrThrow(
    equalCommit.financial_confirmation.type,
    'none',
    'equal-total edit still requires explicit save confirmation',
  );
  assertEqualOrThrow(
    getPaidOrderAdjustmentMessage('ar', 'collect', '٥٠'),
    'يجب تحصيل مبلغ إضافي قدره ٥٠ جنيه',
    'Arabic collection confirmation is localized',
  );
  assertEqualOrThrow(
    getPaidOrderAdjustmentMessage('ar', 'refund', '٥٠'),
    'يجب رد مبلغ قدره ٥٠ جنيه',
    'Arabic refund confirmation is localized',
  );
  assertEqualOrThrow(
    getPaidOrderAdjustmentMessage('ar', 'none', '٠'),
    'لا يوجد فرق في المبلغ',
    'Arabic equal-total confirmation is localized',
  );
  assertEqualOrThrow(
    getPaidOrderAdjustmentMessage('en', 'none', '0'),
    'No amount difference',
    'English equal-total confirmation is localized',
  );
  assertOrThrow(
    isSupportedSecureEditStatus('completed', 'paid'),
    'fully paid completed orders are eligible for backend preview',
  );
  assertOrThrow(
    isSupportedSecureEditStatus('pending', 'unpaid'),
    'existing unpaid order editing remains eligible',
  );
  assertOrThrow(
    !isSupportedSecureEditStatus('pending', 'partial'),
    'partially paid orders remain unsupported',
  );
  assertOrThrow(
    !isSupportedSecureEditStatus('cancelled', 'unpaid'),
    'cancelled orders remain unsupported',
  );
  assertOrThrow(
    isStalePaidOrderEditPreview('PAID_ORDER_PREVIEW_STALE'),
    'stale backend previews are recognized',
  );
  assertOrThrow(
    !isStalePaidOrderEditPreview('UNSUPPORTED_PAID_ORDER'),
    'unsupported order errors are not mistaken for stale previews',
  );
  const requestLock = { current: false };
  assertOrThrow(tryBeginSecureEditRequest(requestLock), 'first save acquires the request lock');
  assertOrThrow(
    !tryBeginSecureEditRequest(requestLock),
    'duplicate save is blocked while in flight',
  );
  finishSecureEditRequest(requestLock);
  assertOrThrow(tryBeginSecureEditRequest(requestLock), 'a finished request releases the lock');
  finishSecureEditRequest(requestLock);

  const optionEditPayload = buildSecureOrderEditPayload(
    'owner-token',
    [
      {
        id: 201,
        productId: 'prod-juice',
        quantity: 2,
        variantId: 'var-large',
        variantSelection: { id: 'var-large', name: 'Large', price: 80 },
        addons: [{ id: 'addon-honey', quantity: 1 }],
        specialInstructions: 'Less ice',
      },
    ],
    [],
  );
  assertEqualOrThrow(
    optionEditPayload.items[0].variant_id,
    'var-large',
    'edited existing item forwards variant_id',
  );
  assertEqualOrThrow(
    (optionEditPayload.items[0].addons as any[])[0].id,
    'addon-honey',
    'edited existing item forwards addons',
  );
  assertEqualOrThrow(
    secureEditLineUnitTotal({
      unitPrice: 80,
      addons: [{ id: 'addon-honey', name: 'Extra Honey', price: 15, quantity: 2 }],
    }),
    110,
    'line unit total includes addon prices and quantities',
  );
  assertEqualOrThrow(
    secureEditLineVariantName({ id: 'var-large', name: 'Large' }),
    'Large',
    'variant display name is extracted from variant selection',
  );

  console.log('Secure order edit UI payload tests passed.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
