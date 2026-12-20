'use client';

import { useReducer, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { OwnerPinAuthorizationModal } from '@/components/auth/OwnerPinAuthorizationModal';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import api from '@/lib/api';
import {
  initialOwnerOrderActionFlow,
  ownerOrderActionFlowReducer,
  type OwnerOrderOperation,
} from '@/lib/owner-order-action-flow';

const operationNames: Record<OwnerOrderOperation, string> = {
  edit: 'order.edit',
  cancel: 'order.cancel',
};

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

export default function OwnerOrderActions() {
  const tCommon = useTranslations('common');
  const tOrders = useTranslations('orders');
  const tPrint = useTranslations('print');
  const tAudit = useTranslations('audit');
  const locale = useLocale();
  const [flow, dispatch] = useReducer(ownerOrderActionFlowReducer, initialOwnerOrderActionFlow);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupResult, setLookupResult] = useState<InvoiceLookupResult | null>(null);
  const [todayDate, setTodayDate] = useState<string | null>(null);
  const title =
    flow.step !== 'closed' &&
    (flow.operation === 'edit'
      ? tOrders('editItemTitle', { name: tAudit('entity.order') })
      : tOrders('cancel'));

  const openAction = (operation: OwnerOrderOperation) => {
    setLookupError(null);
    setLookupResult(null);
    setTodayDate(null);
    dispatch({ type: 'open', operation });
  };
  const lookupInvoice = async () => {
    if (flow.step !== 'operation') return;
    const sequenceNumber = flow.invoiceNumber.trim();
    if (!/^[0-9]+$/.test(sequenceNumber) || /^0+$/.test(sequenceNumber)) {
      setLookupError(
        locale.startsWith('ar')
          ? 'أدخل رقم تسلسلي موجبًا يحتوي على أرقام فقط.'
          : 'Enter a positive numeric invoice sequence number.',
      );
      return;
    }
    setLookupLoading(true);
    setLookupError(null);
    setLookupResult(null);
    try {
      const response = await api.post('/owner-pin/lookup-invoice', {
        authorization: flow.authorization,
        sequenceNumber,
        operation: operationNames[flow.operation],
      });
      setLookupResult(response.data as InvoiceLookupResult);
    } catch (error: unknown) {
      const response = (error as { response?: { data?: { error?: unknown } } }).response;
      setLookupError(
        typeof response?.data?.error === 'string'
          ? response.data.error
          : 'Invoice lookup failed. Try again.',
      );
    } finally {
      setLookupLoading(false);
    }
  };

  return (
    <>
      <div className="flex shrink-0 items-center gap-1" data-testid="owner-order-actions">
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="owner-order-edit-button"
          onClick={() => openAction('edit')}
        >
          {tOrders('editItemTitle', { name: tAudit('entity.order') })}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="owner-order-cancel-button"
          onClick={() => openAction('cancel')}
        >
          {tOrders('cancel')}
        </Button>
      </div>

      <OwnerPinAuthorizationModal
        open={flow.step === 'pin'}
        operation={flow.step === 'closed' ? operationNames.edit : operationNames[flow.operation]}
        title={title || undefined}
        onAuthorized={(authorization, context) => {
          setTodayDate(context?.todayDate ?? null);
          dispatch({ type: 'authorized', authorization });
        }}
        onClose={() => dispatch({ type: 'pin-closed' })}
      />

      <Dialog
        open={flow.step === 'operation'}
        onOpenChange={(open) => {
          if (!open) {
            setLookupError(null);
            setLookupResult(null);
            setTodayDate(null);
            dispatch({ type: 'operation-closed' });
          }
        }}
      >
        {flow.step === 'operation' && (
          <DialogContent data-testid="owner-order-operation-modal">
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription>{tCommon('notAvailable')}</DialogDescription>
            </DialogHeader>
            <div className="space-y-2">
              {todayDate && (
                <p className="text-sm text-muted-foreground">
                  {locale.startsWith('ar') ? 'تاريخ اليوم' : 'Today'}: {todayDate}
                </p>
              )}
              <Label htmlFor="owner-order-invoice-number">{tPrint('invoiceNumber')}</Label>
              <Input
                id="owner-order-invoice-number"
                data-testid="owner-order-invoice-number"
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                value={flow.invoiceNumber}
                onChange={(event) => {
                  setLookupError(null);
                  setLookupResult(null);
                  dispatch({
                    type: 'invoice-changed',
                    value: event.target.value.replace(/[^0-9]/g, ''),
                  });
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void lookupInvoice();
                  }
                }}
                placeholder={
                  locale.startsWith('ar')
                    ? 'أدخل رقم الفاتورة فقط، مثال: 15'
                    : 'Enter invoice sequence number only, example: 15'
                }
              />
              <Button
                type="button"
                onClick={lookupInvoice}
                disabled={lookupLoading || !flow.invoiceNumber.trim()}
              >
                {lookupLoading ? tCommon('loading') : 'Find invoice'}
              </Button>
              {lookupError && (
                <p role="alert" className="text-sm font-medium text-red-600">
                  {lookupError}
                </p>
              )}
              {lookupResult && (
                <div className="space-y-3 rounded-md border p-3" data-testid="owner-order-invoice-result">
                  <div className="grid grid-cols-2 gap-2 text-sm">
                    <div><span className="font-medium">Invoice:</span> {lookupResult.invoiceNumber}</div>
                    <div><span className="font-medium">Status:</span> {lookupResult.order.status}</div>
                    <div><span className="font-medium">Date:</span> {lookupResult.order.date}</div>
                    <div><span className="font-medium">Payment:</span> {lookupResult.bill.paymentStatus}</div>
                  </div>
                  <div className="space-y-1">
                    {lookupResult.order.items.map((item) => (
                      <div key={item.id} className="flex justify-between gap-3 text-sm">
                        <span>{item.name} x {item.quantity}</span>
                        <span>{item.unitPrice} each · {item.total}</span>
                      </div>
                    ))}
                  </div>
                  <div className="border-t pt-2 text-sm space-y-1">
                    {lookupResult.bill.discountAmount > 0 && (
                      <div className="flex justify-between">
                        <span>Discount</span><span>{lookupResult.bill.discountAmount}</span>
                      </div>
                    )}
                    <div className="flex justify-between font-semibold">
                      <span>Total</span><span>{lookupResult.bill.total}</span>
                    </div>
                  </div>
                </div>
              )}
            </div>
            <div className="flex justify-end">
              <Button
                type="button"
                variant="outline"
                onClick={() => dispatch({ type: 'operation-closed' })}
              >
                {tCommon('close')}
              </Button>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
