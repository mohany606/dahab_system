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
  isMatchingOrderCancellationPreview,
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

type RenewalAction = 'lookup' | 'preview' | 'commit' | null;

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
    (typeof preview.orderId !== 'string' && !Number.isSafeInteger(preview.orderId)) ||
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
  const [reason, setReason] = useState('');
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
  const authorizationRef = useRef<string | null>(null);
  const renewalAction = useRef<RenewalAction>(null);

  const setActiveAuthorization = (grant: string | null) => {
    authorizationRef.current = grant;
    setAuthorization(grant);
  };

  const isAuthorizationFailure = (response: CancellationRequestError['response']) =>
    response?.status === 403 && response.data?.code === 'owner_authorization_invalid';

  const clearPreview = () => {
    setPreview(null);
    setCashReturned(false);
    idempotencyKey.current = null;
  };

  const handleClose = () => {
    setReason('');
    setActiveAuthorization(null);
    renewalAction.current = null;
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
    if (errorCode === 'permission_denied') {
      setError(
        isArabic
          ? 'لا يملك حسابك صلاحية إلغاء الطلب بموافقة المالك.'
          : 'Your account does not have permission to cancel orders with Owner approval.',
      );
      return;
    }
    if (errorCode === 'reversal_failed' || errorCode === 'transaction_failed') {
      setError(
        errorCode === 'reversal_failed'
          ? isArabic
            ? 'فشل تسجيل العكس المالي. لم يتم الإلغاء. لا تُعد المبلغ مرتين.'
            : 'Reversal failed. Nothing was cancelled. Do not return cash twice.'
          : isArabic
            ? 'فشلت معاملة قاعدة البيانات. لم يتم الإلغاء.'
            : 'Database transaction failed. Nothing was cancelled.',
      );
      return;
    }
    if (isStaleOrderCancellationPreview(errorCode)) {
      setError(
        isArabic
          ? 'تغير الطلب منذ المعاينة. أعد البحث واطلب معاينة جديدة.'
          : 'The order changed after preview. Look up the invoice and request a new preview.',
      );
      return;
    }
    if (errorCode === 'invoice_not_found') {
      setError(isArabic ? 'لم يتم العثور على الفاتورة.' : 'Invoice not found.');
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
    if (process.env.NODE_ENV === 'development')
      console.warn(
        '[order.cancel] Unexpected response',
        typeof errorCode === 'string' ? errorCode : 'invalid_response',
      );
    setError(
      !isArabic && typeof fallback === 'string'
        ? fallback
        : isArabic
          ? 'حدث خطأ غير متوقع أثناء مراجعة الإلغاء. تحقق من اتصال الخادم.'
          : 'The order could not be cancelled. Try again.',
    );
  };

  const lookupInvoice = async (authorizationOverride?: string) => {
    const activeAuthorization = authorizationOverride ?? authorizationRef.current ?? authorization;
    if (
      lookupLoading ||
      uncertainRequest ||
      !activeAuthorization ||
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
        authorization: activeAuthorization,
        sequenceNumber: sequence,
        operation: 'order.cancel',
      });
      setLookupResult(response.data as InvoiceLookupResult);
    } catch (requestFailure: unknown) {
      const response = requestError(requestFailure);
      if (!authorizationOverride && isAuthorizationFailure(response)) {
        renewalAction.current = 'lookup';
        setRenewPinOpen(true);
        setLookupError(
          isArabic
            ? 'انتهت صلاحية التفويض. أدخل رمز المالك لاستئناف البحث.'
            : 'Owner authorization expired. Enter the Owner PIN, to resume lookup.',
        );
      } else {
        setLookupError(
          response?.data?.code === 'order_already_cancelled'
            ? isArabic
              ? 'تم إلغاء هذه الفاتورة بالفعل.'
              : 'Invoice already cancelled.'
            : isArabic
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

  const requestPreview = async (authorizationOverride?: string) => {
    const activeAuthorization = authorizationOverride ?? authorizationRef.current ?? authorization;
    if (
      !lookupResult ||
      !activeAuthorization ||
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
        { authorization: activeAuthorization },
      );
      const result = readPreview(response.data);
      if (
        !result ||
        !isMatchingOrderCancellationPreview(
          result,
          lookupResult.order.id,
          lookupResult.invoiceNumber,
        )
      ) {
        throw new Error('The server returned an invalid cancellation preview.');
      }
      setPreview(result);
    } catch (requestFailure: unknown) {
      const response = requestError(requestFailure);
      if (!authorizationOverride && isAuthorizationFailure(response)) {
        renewalAction.current = 'preview';
        setRenewPinOpen(true);
        setError(
          isArabic
            ? 'انتهت صلاحية تفويض المالك. أدخل رمز المالك لاستئناف المعاينة.'
            : 'Owner authorization expired. Enter the Owner PIN to resume preview.',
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
        setActiveAuthorization(null);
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

  const confirmCancellation = async (renewed?: string) => {
    if (
      !lookupResult ||
      !preview ||
      !(authorizationRef.current ?? authorization) ||
      saving ||
      uncertainRequest ||
      !tryBeginOrderCancellationRequest(requestLock.current)
    ) {
      return;
    }
    if (cashRefundRequired && !cashReturned) {
      finishOrderCancellationRequest(requestLock.current);
      return;
    }

    const key = idempotencyKey.current ?? createIdempotencyKey();
    idempotencyKey.current = key;
    const pending: PendingOrderCancellation = {
      orderId: lookupResult.order.id,
      sequenceNumber,
      payload: {
        ...buildOrderCancellationCommitPayload(
          renewed ?? authorizationRef.current ?? authorization!,
          preview,
        ),
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      },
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
      } else if (!renewed && isAuthorizationFailure(response)) {
        renewalAction.current = 'commit';
        setRenewPinOpen(true);
        setError(
          isArabic
            ? 'انتهت صلاحية تفويض المالك. أدخل رمز المالك لاستئناف الإلغاء.'
            : 'Owner authorization expired. Enter the Owner PIN to resume cancellation.',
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
    (preview.reversals?.some((line) => line.cash) ??
      requiresCashReturnConfirmation(lookupResult.bill.paymentStatus, preview.refundAmountMinor)),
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
          setActiveAuthorization(grant);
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
          const action = renewalAction.current;
          renewalAction.current = null;
          setActiveAuthorization(grant);
          setRenewPinOpen(false);
          if (action === 'commit') void confirmCancellation(grant);
          if (action === 'lookup') void lookupInvoice(grant);
          if (action === 'preview') void requestPreview(grant);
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
                    {lookupResult.order.items
                      .filter(
                        (item) =>
                          !['cancelled', 'voided', 'void_adjustment', 'refunded'].includes(
                            String(item.status || '').toLowerCase(),
                          ),
                      )
                      .map((item) => (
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
                        {isArabic ? 'إجمالي العكس المالي:' : 'Total reversal:'}{' '}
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
                  {preview.reversals?.map((line) => (
                    <p key={line.method}>
                      {line.method}:{' '}
                      {fmt(line.amountCents / getCurrencyMinorUnitFactor(preview.currency))}
                    </p>
                  ))}
                  {preview.reversals?.some((line) => !line.cash && line.method !== 'wallet') && (
                    <p>
                      {isArabic
                        ? 'يُسجّل العكس محاسبيًا فقط. يجب رد المدفوعات الخارجية عبر مزود الدفع.'
                        : 'Accounting reversal only. Return external payments through the provider separately.'}
                    </p>
                  )}
                  <Input
                    aria-label={isArabic ? 'سبب الإلغاء' : 'Cancellation reason'}
                    placeholder={isArabic ? 'سبب الإلغاء' : 'Cancellation reason'}
                    maxLength={500}
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                  />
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
                          ? 'أؤكد أنني أعدت الجزء النقدي إلى العميل.'
                          : 'I confirm the cash portion has been returned to the customer.'}
                      </span>
                    </label>
                  ) : preview.refundAmountMinor > 0 ? null : (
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
