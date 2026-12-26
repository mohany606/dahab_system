/**
 * Frontend secure-order-cancellation request and confirmation characterization.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/secure-order-cancellation-ui.test.ts
 */
const fs = require('node:fs');
const path = require('node:path');
const {
  buildOrderCancellationCommitPayload,
  finishOrderCancellationRequest,
  isCancelledOrderStatus,
  isMatchingOrderCancellationPreview,
  isStaleOrderCancellationPreview,
  isUncertainOrderCancellationCommit,
  isUnsupportedOrderCancellation,
  requiresCashReturnConfirmation,
  tryBeginOrderCancellationRequest,
} = require('../frontend/src/lib/secure-order-cancellation');
const { assertEqualOrThrow, assertOrThrow } = require('./helpers/test-setup');

async function main() {
  const paidPreview = {
    orderId: 'order-1',
    invoiceNumber: 'INV-15',
    refundAmountMinor: 1250,
    currency: 'EGP',
    previewFingerprint: 'paid-preview-fingerprint',
  };
  const paidPayload = buildOrderCancellationCommitPayload('owner-grant', paidPreview);
  assertEqualOrThrow(
    paidPayload.authorization,
    'owner-grant',
    'commit preserves Owner authorization',
  );
  assertEqualOrThrow(
    paidPayload.financial_confirmation.refundAmountMinor,
    1250,
    'paid cancellation confirms the backend-calculated full refund',
  );
  assertEqualOrThrow(
    paidPayload.financial_confirmation.previewFingerprint,
    paidPreview.previewFingerprint,
    'paid commit is bound to the exact preview',
  );
  assertEqualOrThrow(
    paidPayload.financial_confirmation.confirmed,
    true,
    'commit confirmation is explicit',
  );
  assertOrThrow(
    requiresCashReturnConfirmation('paid', paidPreview.refundAmountMinor),
    'a positive paid-order refund requires confirmation that cash was returned',
  );

  const unpaidPreview = {
    ...paidPreview,
    refundAmountMinor: 0,
    previewFingerprint: 'unpaid-preview-fingerprint',
  };
  const unpaidPayload = buildOrderCancellationCommitPayload('owner-grant', unpaidPreview);
  assertEqualOrThrow(
    unpaidPayload.financial_confirmation.refundAmountMinor,
    0,
    'unpaid cancellation confirms a zero refund',
  );
  assertOrThrow(
    !requiresCashReturnConfirmation('unpaid', unpaidPreview.refundAmountMinor),
    'unpaid cancellation does not require cash-return confirmation',
  );
  assertOrThrow(
    !requiresCashReturnConfirmation('paid', 0),
    'a zero-amount cancellation does not claim cash was returned',
  );

  assertOrThrow(
    isStaleOrderCancellationPreview('CANCELLATION_PREVIEW_STALE'),
    'stale previews are recognized',
  );
  assertOrThrow(
    !isStaleOrderCancellationPreview('unsupported_paid_order'),
    'unsupported orders are not misreported as stale previews',
  );
  assertOrThrow(
    isMatchingOrderCancellationPreview(
      { ...paidPreview, orderId: '6' },
      6,
      paidPreview.invoiceNumber,
    ),
    'preview accepts the backend string order ID against the lookup numeric order ID',
  );
  assertOrThrow(
    !isMatchingOrderCancellationPreview(
      { ...paidPreview, orderId: '7' },
      6,
      paidPreview.invoiceNumber,
    ),
    'preview still rejects a preview for a different order',
  );
  assertOrThrow(
    isMatchingOrderCancellationPreview(
      { ...paidPreview, orderId: '8', invoiceNumber: null },
      '8',
      null,
    ),
    'preview accepts a bill-less unpaid order when orderId matches',
  );
  assertOrThrow(
    !isMatchingOrderCancellationPreview(
      { ...paidPreview, orderId: '9', invoiceNumber: null },
      '8',
      null,
    ),
    'preview rejects a bill-less order when orderId differs',
  );
  for (const code of [
    'order_already_cancelled',
    'unsupported_order_billing',
    'unsupported_paid_order',
    'cash_refund_required',
    'cash_session_required',
  ]) {
    assertOrThrow(isUnsupportedOrderCancellation(code), `${code} is treated as unsupported`);
  }
  assertOrThrow(isCancelledOrderStatus('cancelled'), 'cancelled status verifies completion');
  assertOrThrow(isCancelledOrderStatus('voided'), 'voided status blocks a duplicate cancellation');
  assertOrThrow(
    !isCancelledOrderStatus('pending'),
    'active orders remain eligible for verification',
  );

  const lock = { current: false };
  assertOrThrow(tryBeginOrderCancellationRequest(lock), 'first submit acquires the request lock');
  assertOrThrow(!tryBeginOrderCancellationRequest(lock), 'duplicate submit is blocked');
  finishOrderCancellationRequest(lock);
  assertOrThrow(tryBeginOrderCancellationRequest(lock), 'completed request releases the lock');
  finishOrderCancellationRequest(lock);

  assertOrThrow(
    isUncertainOrderCancellationCommit(new Error('network failure')),
    'transport failures require verification',
  );
  assertOrThrow(
    isUncertainOrderCancellationCommit({ response: { status: 500 } }),
    'server failures require verification',
  );
  assertOrThrow(
    !isUncertainOrderCancellationCommit({ response: { status: 403 } }),
    'authorization rejection is not treated as an uncertain commit',
  );

  const componentSource = fs.readFileSync(
    path.resolve(process.cwd(), 'frontend/src/components/pos/OwnerOrderCancellation.tsx'),
    'utf8',
  );
  assertOrThrow(
    /headers: \{ 'Idempotency-Key': pending\.idempotencyKey \}/.test(componentSource),
    'uncertain retries preserve the original idempotency key',
  );
  assertOrThrow(/sendCommit\(pending\)/.test(componentSource), 'retry sends the original request');
  assertOrThrow(
    /setUncertainRequest\(pending\)/.test(componentSource),
    'uncertain outcomes retain the pending request',
  );
  assertOrThrow(/order\.cancel/.test(componentSource), 'cancellation uses its own Owner operation');
  assertOrThrow(
    /I confirm the cash portion has been returned/.test(componentSource),
    'English paid cancellation requires cash-return confirmation',
  );
  assertOrThrow(
    /أؤكد أنني أعدت الجزء النقدي/.test(componentSource),
    'Arabic paid cancellation requires cash-return confirmation',
  );
  assertOrThrow(
    /isStaleOrderCancellationPreview\(errorCode\)/.test(componentSource),
    'stale backend previews are handled',
  );
  assertOrThrow(
    /\/owner-pin\/recent-orders/.test(componentSource),
    'cancellation dialog fetches recent orders so cashier can pick any of the latest orders',
  );
  assertOrThrow(
    /\/owner-pin\/select-order/.test(componentSource),
    'selecting a recent order binds Owner PIN authorization to that exact order',
  );
  assertOrThrow(
    /data-testid="secure-order-cancel-another"/.test(componentSource),
    'cashier can start a fresh authorized removal for another recent order',
  );
  const cashSessionSource = fs.readFileSync(
    path.resolve(process.cwd(), 'frontend/src/hooks/useCashSession.ts'),
    'utf8',
  );
  assertOrThrow(
    /flo:order-updated/.test(cashSessionSource),
    'live cash session hook refreshes expected cash after order removal',
  );

  console.log('Secure order cancellation UI tests passed.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
