'use client';

import { useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { OwnerPinAuthorizationModal } from '@/components/auth/OwnerPinAuthorizationModal';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import api from '@/lib/api';
import { getCurrencyMinorUnitFactor } from '@/lib/countries';
import {
  buildOrderCancellationCommitPayload,
  finishOrderCancellationRequest,
  isCancelledOrderStatus,
  isStaleOrderCancellationPreview,
  isUncertainOrderCancellationCommit,
  isUnsupportedOrderCancellation,
  requiresCashReturnConfirmation,
  tryBeginOrderCancellationRequest,
  type OrderCancellationRequestLock,
  type PendingOrderCancellation,
  type SecureOrderCancellationPreview,
} from '@/lib/secure-order-cancellation';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';

interface InvoiceLookupResult {
  invoiceNumber: string;
  order: {
    id: string;
    orderNumber: string;
    date: string;
    status: string;
    items: Array<{
      id: string;
      name: string;
      quantity: number;
      unitPrice: number;
      total: number;
      status: string;
    }>;
  };
  bill: {
    id: string;
    subtotal: number;
    discountAmount: number;
    taxAmount: number;
    total: number;
    paidAmount: number;
    balance: number;
    paymentStatus: string;
  };
}

interface OwnerOrderCancellationProps {
  open: boolean;
  onClose: () => void;
}

interface CancellationRequestError {
  response?: {
    status?: number;
    data?: { error?: unknown; code?: unknown };
  };
}

function requestError(error: unknown): CancellationRequestError['response'] {
  return (error as CancellationRequestError | null)?.response;
}

function createIdempotencyKey(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `order-cancel-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function readPreview(value: unknown): SecureOrderCancellationPreview | null {
  if (!value || typeof value !== 'object') return null;
  const preview = value as Partial<SecureOrderCancellationPreview>;
  if (
    typeof preview.orderId !== 'string' ||
    !preview.orderId ||
    !Number.isSafeInteger(preview.refundAmountMinor) ||
    Number(preview.refundAmountMinor) < 0 ||
    typeof preview.currency !== 'string' ||
    !preview.currency ||
    typeof preview.previewFingerprint !== 'string' ||
    !preview.previewFingerprint
  ) {
    return null;
  }
  return preview as SecureOrderCancellationPreview;
}

export default function OwnerOrderCancellation({ open, onClose }: OwnerOrderCancellationProps) {
  const locale = useLocale();
  const tCommon = useTranslations('common');
  const tOrders = useTranslations('orders');
  const tPrint = useTranslations('print');
  const fmt = useFormatCurrency();
  const isArabic = locale.startsWith('ar');
  const [authorization, setAuthorization] = useState<string | null>(null);
  const [todayDate, setTodayDate] = useState<string | null>(null);
  const [sequenceNumber, setSequenceNumber] = useState('');
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupResult, setLookupResult] = useState<InvoiceLookupResult | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [preview, setPreview] = useState<SecureOrderCancellationPreview | null>(null);
  const [cashReturned, setCashReturned] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [completionMessage, setCompletionMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [renewPinOpen, setRenewPinOpen] = useState(false);
  const [uncertainRequest, setUncertainRequest] = useState<PendingOrderCancellation | null>(null);
  const requestLock = useRef<OrderCancellationRequestLock>({ current: false });
  const idempotencyKey = useRef<string | null>(null);
  const acceptedPin = useRef(false);

  const clearPreview = () => {
    setPreview(null);
    setCashReturned(false);
    idempotencyKey.current = null;
  };

  const handleClose = () => {
    setAuthorization(null);
    setTodayDate(null);
    setSequenceNumber('');
    setLookupResult(null);
    setLookupError(null);
    clearPreview();
    setSaved(false);
    setCompletionMessage(null);
    setError(null);
    setRenewPinOpen(false);
    onClose();
  };

  const showError = (errorCode: unknown, fallback?: unknown) => {
    if (isStaleOrderCancellationPreview(errorCode)) {
      setError(
        isArabic
          ? 'تغير الطلب منذ المعاينة. أعد البحث واطلب معاينة جديدة.'
          : 'The order changed after preview. Look up the invoice and request a new preview.',
      );
      return;
    }
    if (errorCode === 'cash_session_required') {
      setError(
        isArabic
          ? 'يلزم فتح جلسة نقدية قبل رد المبلغ.'
          : 'An active cash session is required before issuing the refund.',
      );
      return;
    }
    if (errorCode === 'cash_refund_required') {
      setError(
        isArabic
          ? 'يدعم إلغاء الطلبات المدفوعة الدفع النقدي الكامل فقط.'
          : 'Paid-order cancellation supports a single full cash payment only.',
      );
      return;
    }
    if (errorCode === 'unsupported_paid_order') {
      setError(
        isArabic
          ? 'لا يمكن إلغاء الفاتورة المدفوعة بسبب دفعة أو تصحيح أو مردود سابق.'
          : 'This paid invoice is unsupported because it has a prior refund, correction, or payment change.',
      );
      return;
    }
    if (errorCode === 'unsupported_order_billing') {
      setError(
        isArabic
          ? 'لا يدعم الإلغاء الفواتير المقسمة أو المدفوعات الجزئية أو المردودة سابقًا.'
          : 'Cancellation does not support split bills, partial payments, or previously refunded invoices.',
      );
      return;
    }
    if (errorCode === 'order_already_cancelled') {
      setError(isArabic ? 'تم إلغاء هذا الطلب بالفعل.' : 'This order has already been cancelled.');
      return;
    }
    if (isUnsupportedOrderCancellation(errorCode)) {
      setError(
        isArabic
          ? 'لا يمكن إلغاء هذا الطلب بسبب حالته أو تفاصيل الفاتورة.'
          : 'This order cannot be cancelled because of its status or billing details.',
      );
      return;
    }
    setError(
      !isArabic && typeof fallback === 'string'
        ? fallback
        : isArabic
          ? 'تعذر إلغاء الطلب. حاول مرة أخرى.'
          : 'The order could not be cancelled. Try again.',
    );
  };

  const lookupInvoice = async () => {
    if (
      lookupLoading ||
      uncertainRequest ||
      !authorization ||
      !tryBeginOrderCancellationRequest(requestLock.current)
    ) {
      return;
    }
    const sequence = sequenceNumber.trim();
    if (!/^[0-9]+$/.test(sequence) || /^0+$/.test(sequence)) {
      setLookupError(
        isArabic
          ? 'أدخل رقم تسلسل فاتورة موجبًا يتكون من أرقام فقط.'
          : 'Enter a positive invoice sequence number using digits only.',
      );
      finishOrderCancellationRequest(requestLock.current);
      return;
    }

    setLookupLoading(true);
    setLookupError(null);
    setError(null);
    setLookupResult(null);
    clearPreview();
    setSaved(false);
    try {
      const response = await api.post('/owner-pin/lookup-invoice', {
        authorization,
        sequenceNumber: sequence,
        operation: 'order.cancel',
      });
      setLookupResult(response.data as InvoiceLookupResult);
    } catch (requestFailure: unknown) {
      const response = requestError(requestFailure);
      if (response?.status === 403) {
        setRenewPinOpen(true);
        setLookupError(
          isArabic
            ? 'انتهت صلاحية التفويض. أدخل PIN المالك ثم أعد البحث.'
            : 'Owner authorization expired. Enter the Owner PIN, then look up the invoice again.',
        );
      } else {
        setLookupError(
          isArabic
            ? response?.status === 404
              ? 'لم يتم العثور على الفاتورة. تحقق من رقم التسلسل.'
              : 'فشل البحث عن الفاتورة. حاول مرة أخرى.'
            : typeof response?.data?.error === 'string'
              ? response.data.error
              : 'Invoice lookup failed. Try again.',
        );
      }
    } finally {
      finishOrderCancellationRequest(requestLock.current);
      setLookupLoading(false);
    }
  };

  const requestPreview = async () => {
    if (
      !lookupResult ||
      !authorization ||
      saving ||
      !tryBeginOrderCancellationRequest(requestLock.current)
    ) {
      return;
    }
    setSaving(true);
    setError(null);
    clearPreview();
    try {
      const response = await api.post(
        `/orders/${encodeURIComponent(lookupResult.order.id)}/cancel/preview`,
        { authorization },
      );
      const result = readPreview(response.data);
      const invoice = result?.invoiceNumber ?? result?.invoice;
      if (
        !result ||
        result.orderId !== lookupResult.order.id ||
        (typeof invoice === 'string' && invoice !== lookupResult.invoiceNumber)
      ) {
        throw new Error('The server returned an invalid cancellation preview.');
      }
      setPreview(result);
    } catch (requestFailure: unknown) {
      const response = requestError(requestFailure);
      if (response?.status === 403) {
        setRenewPinOpen(true);
        setError(
          isArabic
            ? 'انتهت صلاحية تفويض المالك. أدخل PIN المالك واطلب المعاينة مرة أخرى.'
            : 'Owner authorization expired. Enter the Owner PIN and request the preview again.',
        );
      } else {
        showError(response?.data?.code, response?.data?.error);
      }
    } finally {
      finishOrderCancellationRequest(requestLock.current);
      setSaving(false);
    }
  };

  const applyCancellation = (message?: string) => {
    setUncertainRequest(null);
    setPreview(null);
    setSaved(true);
    setCompletionMessage(
      message ?? (isArabic ? 'تم إلغاء الطلب بنجاح.' : 'The order was cancelled successfully.'),
    );
    setError(null);
    idempotencyKey.current = null;
    window.dispatchEvent(new Event('flo:order-updated'));
  };

  const verifyUncertainRequest = async (pending: PendingOrderCancellation) => {
    try {
      const response = await api.get(`/orders/${encodeURIComponent(pending.orderId)}`);
      const status = response.data?.order?.status;
      if (isCancelledOrderStatus(status)) {
        applyCancellation(
          isArabic
            ? 'الطلب ملغى بالفعل. لن يُرسل طلب استرداد إضافي.'
            : 'The order is already cancelled. No additional refund will be submitted.',
        );
        return;
      }
      if (typeof status === 'string' && status) {
        setUncertainRequest(null);
        setAuthorization(null);
        setLookupResult(null);
        clearPreview();
        setCashReturned(false);
        setSaved(false);
        setError(
          isArabic
            ? 'لم يُطبق طلب الإلغاء السابق. أدخل PIN المالك مرة أخرى واطلب معاينة جديدة.'
            : 'The original cancellation was not applied. Enter the Owner PIN again and request a new preview.',
        );
        return;
      }
      throw new Error('Order status was unavailable during cancellation verification.');
    } catch {
      setError(
        isArabic
          ? 'تعذر التحقق من نتيجة الإلغاء. أعد المحاولة بالطلب الأصلي؛ لا تبدأ استردادًا جديدًا.'
          : 'The cancellation outcome could not be verified. Retry the original request; do not start another refund.',
      );
    }
  };

  const sendCommit = async (pending: PendingOrderCancellation) => {
    const response = await api.post(
      `/orders/${encodeURIComponent(pending.orderId)}/cancel`,
      pending.payload,
      { headers: { 'Idempotency-Key': pending.idempotencyKey } },
    );
    if (String(response.data?.order?.id) !== pending.orderId) {
      throw new Error('The server returned an invalid cancellation result.');
    }
    applyCancellation();
  };

  const confirmCancellation = async () => {
    if (
      !lookupResult ||
      !preview ||
      !authorization ||
      saving ||
      uncertainRequest ||
      !tryBeginOrderCancellationRequest(requestLock.current)
    ) {
      return;
    }
    const requiresCash = requiresCashReturnConfirmation(
      lookupResult.bill.paymentStatus,
      preview.refundAmountMinor,
    );
    if (requiresCash && !cashReturned) return;

    const key = idempotencyKey.current ?? createIdempotencyKey();
    idempotencyKey.current = key;
    const pending: PendingOrderCancellation = {
      orderId: lookupResult.order.id,
      sequenceNumber,
      payload: buildOrderCancellationCommitPayload(authorization, preview),
      idempotencyKey: key,
    };
    setSaving(true);
    setError(null);
    try {
      await sendCommit(pending);
    } catch (requestFailure: unknown) {
      const response = requestError(requestFailure);
      if (isUncertainOrderCancellationCommit(requestFailure)) {
        setUncertainRequest(pending);
        setError(
          isArabic
            ? 'تعذر تأكيد نتيجة الإلغاء. أعد التحقق باستخدام الطلب الأصلي؛ لا ترد المبلغ مرة أخرى.'
            : 'The cancellation outcome is uncertain. Verify by retrying the original request; do not refund the cash again.',
        );
      } else if (response?.status === 403) {
        clearPreview();
        setRenewPinOpen(true);
        setError(
          isArabic
            ? 'انتهت صلاحية تفويض المالك. أدخل PIN المالك واطلب معاينة جديدة.'
            : 'Owner authorization expired. Enter the Owner PIN and request a new preview.',
        );
      } else {
        clearPreview();
        showError(response?.data?.code, response?.data?.error);
      }
    } finally {
      finishOrderCancellationRequest(requestLock.current);
      setSaving(false);
    }
  };

  const retryUncertainRequest = async () => {
    const pending = uncertainRequest;
    if (!pending || saving || !tryBeginOrderCancellationRequest(requestLock.current)) {
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await sendCommit(pending);
    } catch (requestFailure: unknown) {
      if (isUncertainOrderCancellationCommit(requestFailure)) {
        setError(
          isArabic
            ? 'لا تزال النتيجة غير مؤكدة. أعد المحاولة بالطلب الأصلي فقط.'
            : 'The outcome is still uncertain. Retry only with the original request.',
        );
      } else {
        await verifyUncertainRequest(pending);
      }
    } finally {
      finishOrderCancellationRequest(requestLock.current);
      setSaving(false);
    }
  };

  const cashRefundRequired = Boolean(
    preview &&
    lookupResult &&
    requiresCashReturnConfirmation(lookupResult.bill.paymentStatus, preview.refundAmountMinor),
  );
  const pinDialogOpen = open && !authorization && !uncertainRequest && !renewPinOpen;
  const cancellationDialogOpen = open && (Boolean(authorization) || Boolean(uncertainRequest));

  return (
    <>
      <OwnerPinAuthorizationModal
        open={pinDialogOpen}
        operation="order.cancel"
        title={isArabic ? 'تأكيد إلغاء الطلب' : 'Authorize order cancellation'}
        description={
          isArabic
            ? 'أدخل PIN المالك لتفويض إلغاء الطلب المحدد.'
            : 'Enter the Owner PIN to authorize cancellation of the selected order.'
        }
        onAuthorized={(grant, context) => {
          acceptedPin.current = true;
          setAuthorization(grant);
          setTodayDate(context?.todayDate ?? null);
        }}
        onClose={() => {
          if (acceptedPin.current) {
            acceptedPin.current = false;
            return;
          }
          handleClose();
        }}
      />
      <OwnerPinAuthorizationModal
        open={renewPinOpen}
        operation="order.cancel"
        orderId={lookupResult?.order.id}
        title={isArabic ? 'تجديد تفويض المالك' : 'Renew Owner authorization'}
        description={
          isArabic
            ? 'أدخل PIN المالك لتجديد التفويض لإلغاء الطلب المحدد.'
            : 'Enter the Owner PIN to renew authorization for this order cancellation.'
        }
        onAuthorized={(grant) => {
          setAuthorization(grant);
          setRenewPinOpen(false);
          clearPreview();
        }}
        onClose={() => setRenewPinOpen(false)}
      />
      <Dialog
        open={cancellationDialogOpen}
        onOpenChange={(next) => !next && !saving && !lookupLoading && handleClose()}
      >
        <DialogContent
          className="max-h-[85vh] overflow-y-auto sm:max-w-2xl"
          data-testid="owner-order-cancellation-modal"
        >
          <DialogHeader>
            <DialogTitle>{tOrders('cancel')}</DialogTitle>
            <DialogDescription>
              {isArabic
                ? 'ابحث عن فاتورة اليوم لمراجعة الطلب ومعاينة الإلغاء قبل التأكيد.'
                : "Look up today's invoice to review the order and preview its cancellation before confirming."}
            </DialogDescription>
          </DialogHeader>

          {todayDate && (
            <p className="text-sm text-muted-foreground">
              {isArabic ? 'تاريخ اليوم' : 'Today'}: <span dir="ltr">{todayDate}</span>
            </p>
          )}

          {uncertainRequest ? (
            <div className="space-y-3 rounded-md border border-destructive/40 p-3">
              <p role="alert" className="text-sm">
                {isArabic
                  ? `نتيجة إلغاء الفاتورة ${uncertainRequest.sequenceNumber} غير مؤكدة. أعد الطلب نفسه للتحقق باستخدام مفتاح العملية الأصلي.`
                  : `The cancellation result for invoice ${uncertainRequest.sequenceNumber} is uncertain. Retry the identical request with its original idempotency key to verify it.`}
              </p>
              <Button
                type="button"
                onClick={retryUncertainRequest}
                disabled={saving}
                data-testid="secure-order-cancel-retry-original"
              >
                {saving
                  ? tCommon('loading')
                  : isArabic
                    ? 'التحقق من الطلب الأصلي'
                    : 'Verify original request'}
              </Button>
            </div>
          ) : saved ? (
            <p role="status" className="rounded-md bg-success-light p-3 text-sm">
              {completionMessage}
            </p>
          ) : (
            <>
              <div className="space-y-2">
                <Label htmlFor="owner-order-cancel-invoice">{tPrint('invoiceNumber')}</Label>
                <div className="flex flex-wrap gap-2">
                  <Input
                    id="owner-order-cancel-invoice"
                    data-testid="owner-order-cancel-invoice"
                    dir="ltr"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    value={sequenceNumber}
                    onChange={(event) => {
                      setSequenceNumber(event.target.value.replace(/[^0-9]/g, ''));
                      setLookupResult(null);
                      setLookupError(null);
                      setError(null);
                      clearPreview();
                      setSaved(false);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        void lookupInvoice();
                      }
                    }}
                    placeholder={
                      isArabic
                        ? 'أدخل رقم تسلسل فاتورة اليوم، مثال: 15'
                        : "Enter today's invoice sequence number, e.g. 15"
                    }
                    disabled={lookupLoading || saving}
                  />
                  <Button
                    type="button"
                    onClick={() => void lookupInvoice()}
                    disabled={lookupLoading || saving || !sequenceNumber.trim()}
                  >
                    {lookupLoading
                      ? tCommon('loading')
                      : isArabic
                        ? 'بحث عن الفاتورة'
                        : 'Find invoice'}
                  </Button>
                </div>
                {lookupError && (
                  <p role="alert" className="text-sm font-medium text-destructive">
                    {lookupError}
                  </p>
                )}
              </div>

              {lookupResult && (
                <div
                  className="space-y-3 rounded-md border p-3"
                  data-testid="owner-order-cancel-invoice-result"
                >
                  <div className="grid grid-cols-2 gap-2 text-sm">
                    <div>
                      <span className="font-medium">{isArabic ? 'الفاتورة' : 'Invoice'}:</span>{' '}
                      <span dir="ltr">{lookupResult.invoiceNumber}</span>
                    </div>
                    <div>
                      <span className="font-medium">{isArabic ? 'الحالة' : 'Status'}:</span>{' '}
                      {lookupResult.order.status}
                    </div>
                    <div>
                      <span className="font-medium">{isArabic ? 'التاريخ' : 'Date'}:</span>{' '}
                      {lookupResult.order.date}
                    </div>
                    <div>
                      <span className="font-medium">{isArabic ? 'الدفع' : 'Payment'}:</span>{' '}
                      {lookupResult.bill.paymentStatus}
                    </div>
                    <div>
                      <span className="font-medium">{isArabic ? 'الإجمالي' : 'Total'}:</span>{' '}
                      {fmt(lookupResult.bill.total)}
                    </div>
                  </div>
                  <div className="space-y-1 text-sm">
                    {lookupResult.order.items.map((item) => (
                      <div key={item.id} className="flex justify-between gap-3">
                        <span className="text-start">
                          {item.name} × {item.quantity}
                        </span>
                        <span className="tabular-nums">{fmt(item.total)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {error && (
                <p role="alert" className="text-sm font-medium text-destructive">
                  {error}
                </p>
              )}

              {preview && lookupResult && (
                <div
                  className="space-y-3 rounded-md border border-destructive/40 p-3"
                  data-testid="secure-order-cancel-preview"
                >
                  <p className="text-sm">
                    {preview.refundAmountMinor > 0 ? (
                      <>
                        {isArabic ? 'مبلغ الاسترداد الكامل:' : 'Full refund amount:'}{' '}
                        <span dir="ltr" className="tabular-nums">
                          {fmt(
                            preview.refundAmountMinor /
                              getCurrencyMinorUnitFactor(preview.currency),
                          )}{' '}
                          {preview.currency}
                        </span>
                      </>
                    ) : isArabic ? (
                      'لن يتم إنشاء أي مبلغ استرداد لهذا الطلب غير المدفوع.'
                    ) : (
                      'No refund will be created for this unpaid order.'
                    )}
                  </p>
                  {cashRefundRequired ? (
                    <label className="flex items-start gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={cashReturned}
                        onChange={(event) => setCashReturned(event.target.checked)}
                        data-testid="secure-order-cancel-cash-returned"
                        className="mt-1"
                      />
                      <span>
                        {isArabic
                          ? 'أؤكد أنني أعدت المبلغ النقدي الكامل إلى العميل.'
                          : 'I confirm the full cash refund has been returned to the customer.'}
                      </span>
                    </label>
                  ) : (
                    <p className="text-sm">
                      {isArabic
                        ? 'أؤكد إلغاء الطلب دون استرداد.'
                        : 'Confirm cancellation with no refund.'}
                    </p>
                  )}
                  <Button
                    type="button"
                    onClick={() => void confirmCancellation()}
                    disabled={saving || saved || (cashRefundRequired && !cashReturned)}
                    data-testid="secure-order-cancel-confirm"
                  >
                    {saving
                      ? tCommon('loading')
                      : isArabic
                        ? 'تأكيد الإلغاء'
                        : 'Confirm cancellation'}
                  </Button>
                </div>
              )}
            </>
          )}

          <DialogFooter>
            {!uncertainRequest && !saved && lookupResult && !preview && (
              <Button
                type="button"
                onClick={() => void requestPreview()}
                disabled={saving || lookupLoading}
                data-testid="secure-order-cancel-preview-button"
              >
                {saving ? tCommon('loading') : isArabic ? 'معاينة الإلغاء' : 'Preview cancellation'}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              onClick={handleClose}
              disabled={saving || lookupLoading}
            >
              {tCommon('cancel')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
