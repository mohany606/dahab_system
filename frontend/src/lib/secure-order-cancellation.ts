export interface SecureOrderCancellationPreview {
  orderId: string;
  invoiceNumber?: string;
  invoice?: string;
  paymentStatus?: string;
  refundAmountMinor: number;
  currency: string;
  previewFingerprint: string;
}

export interface SecureOrderCancellationCommitPayload {
  authorization: string;
  financial_confirmation: {
    confirmed: true;
    refundAmountMinor: number;
    previewFingerprint: string;
  };
}

export interface PendingOrderCancellation {
  orderId: string;
  sequenceNumber: string;
  payload: SecureOrderCancellationCommitPayload;
  idempotencyKey: string;
}

export type OrderCancellationRequestLock = { current: boolean };

export function buildOrderCancellationCommitPayload(
  authorization: string,
  preview: SecureOrderCancellationPreview,
): SecureOrderCancellationCommitPayload {
  return {
    authorization,
    financial_confirmation: {
      confirmed: true,
      refundAmountMinor: preview.refundAmountMinor,
      previewFingerprint: preview.previewFingerprint,
    },
  };
}

export function requiresCashReturnConfirmation(
  paymentStatus: string,
  refundAmountMinor: number,
): boolean {
  return paymentStatus === 'paid' && refundAmountMinor > 0;
}

export function isStaleOrderCancellationPreview(errorCode: unknown): boolean {
  return errorCode === 'CANCELLATION_PREVIEW_STALE';
}

export function isUnsupportedOrderCancellation(errorCode: unknown): boolean {
  return [
    'order_already_cancelled',
    'unsupported_order_billing',
    'unsupported_paid_order',
    'cash_refund_required',
    'cash_session_required',
  ].includes(String(errorCode));
}

export function isUncertainOrderCancellationCommit(error: unknown): boolean {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  return typeof status !== 'number' || status >= 500;
}

export function isCancelledOrderStatus(status: unknown): boolean {
  return status === 'cancelled' || status === 'voided';
}

export function tryBeginOrderCancellationRequest(lock: OrderCancellationRequestLock): boolean {
  if (lock.current) return false;
  lock.current = true;
  return true;
}

export function finishOrderCancellationRequest(lock: OrderCancellationRequestLock): void {
  lock.current = false;
}
