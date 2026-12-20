'use client';

import { useMemo, useReducer, useRef, useState } from 'react';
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
import AddonModal from '@/components/pos/AddonModal';
import { useConfirm } from '@/hooks/use-confirm';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import type { Addon, Product, ProductVariant } from '@/lib/types';
import { buildSecureOrderEditPayload } from '@/lib/secure-order-edit';
import { useAuthStore } from '@/store/auth';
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

interface SecureEditLine {
  key: string;
  existingId?: string;
  productId: string;
  name: string;
  quantity: number;
  unitPrice: number;
  status?: string;
  notes: string | null;
  originalNotes?: string | null;
  variantId?: string | null;
  variantSelection?: unknown;
  modifierSelection?: unknown;
  addons: Array<{ id?: string | number | null; name: string; price?: number; quantity?: number }>;
  removed?: boolean;
  isNew?: boolean;
}

interface SecureEditLookupItem {
  id: string | number;
  name?: string;
  product_name?: string;
  product_id?: string;
  productId?: string;
  quantity: number;
  unitPrice?: number;
  unit_price?: number;
  total?: number;
  status?: string;
  special_instructions?: string | null;
  notes?: string | null;
  variant_id?: string | null;
  variant_selection?: unknown;
  modifier_selection?: unknown;
  addons?: Array<{
    id?: string | number | null;
    name?: string;
    price?: number;
    quantity?: number;
  }> | null;
}

export default function OwnerOrderActions() {
  const tCommon = useTranslations('common');
  const tOrders = useTranslations('orders');
  const tPrint = useTranslations('print');
  const tAudit = useTranslations('audit');
  const locale = useLocale();
  const fmt = useFormatCurrency();
  const { confirm, ConfirmDialog } = useConfirm();
  const currentTenant = useAuthStore((state) => state.currentTenant);
  const [flow, dispatch] = useReducer(ownerOrderActionFlowReducer, initialOwnerOrderActionFlow);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupResult, setLookupResult] = useState<InvoiceLookupResult | null>(null);
  const [todayDate, setTodayDate] = useState<string | null>(null);
  const [editLines, setEditLines] = useState<SecureEditLine[]>([]);
  const [editError, setEditError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [renewPinOpen, setRenewPinOpen] = useState(false);
  const [authorizationOverride, setAuthorizationOverride] = useState<string | null>(null);
  const [productSearch, setProductSearch] = useState('');
  const [products, setProducts] = useState<Product[]>([]);
  const [customizingProduct, setCustomizingProduct] = useState<Product | null>(null);
  const inFlightRef = useRef(false);
  const idempotencyRef = useRef<string | null>(null);
  const title =
    flow.step !== 'closed' &&
    (flow.operation === 'edit'
      ? tOrders('editItemTitle', { name: tAudit('entity.order') })
      : tOrders('cancel'));
  const estimated = useMemo(() => {
    if (!lookupResult) return null;
    const subtotal = editLines
      .filter((line) => !line.removed)
      .reduce((sum, line) => sum + line.quantity * line.unitPrice, 0);
    const originalSubtotal = Number(lookupResult.bill.subtotal || 0);
    const discount = Number(lookupResult.bill.discountAmount || 0);
    const tax =
      originalSubtotal > 0
        ? Number(lookupResult.bill.taxAmount || 0) * (subtotal / originalSubtotal)
        : Number(lookupResult.bill.taxAmount || 0);
    const charges = Number(lookupResult.bill.total || 0)
      - originalSubtotal
      - Number(lookupResult.bill.taxAmount || 0)
      + discount;
    return {
      subtotal,
      total: Math.max(0, subtotal - Math.min(discount, subtotal) + tax + charges),
    };
  }, [editLines, lookupResult]);

  const closeAll = () => {
    setLookupError(null);
    setLookupResult(null);
    setTodayDate(null);
    setEditLines([]);
    setEditError(null);
    setSaved(false);
    setAuthorizationOverride(null);
    setRenewPinOpen(false);
    setCustomizingProduct(null);
    idempotencyRef.current = null;
    dispatch({ type: 'operation-closed' });
  };

  const updateLineQuantity = (key: string, quantity: number) => {
    if (!Number.isFinite(quantity) || quantity <= 0) return;
    setEditLines((lines) =>
      lines.map((line) => (line.key === key ? { ...line, quantity } : line)),
    );
  };

  const updateLineNotes = (key: string, notes: string) => {
    setEditLines((lines) =>
      lines.map((line) => (line.key === key ? { ...line, notes: notes || null } : line)),
    );
  };

  const removeLine = (key: string) => {
    setEditLines((lines) =>
      lines.map((line) => (line.key === key ? { ...line, removed: true } : line)),
    );
  };

  const addProduct = (
    product: Product,
    quantity: number,
    addons: Addon[],
    specialInstructions: string,
    variant: ProductVariant | null,
  ) => {
    setEditLines((lines) => [
      ...lines,
      {
        key: `new:${crypto.randomUUID?.() ?? `${Date.now()}-${lines.length}`}`,
        productId: product.id,
        name: product.name,
        quantity,
        unitPrice: variant ? Number(variant.price) : Number(product.price),
        notes: specialInstructions || null,
        variantId: variant?.id ?? null,
        variantSelection: variant
          ? {
              id: variant.id,
              name: variant.name,
              price: Number(variant.price),
              sku: variant.sku,
            }
          : null,
        addons: addons.map((addon) => ({
          id: addon.id,
          name: addon.name,
          price: Number(addon.price),
          quantity: Number(addon.quantity ?? 1),
        })),
        isNew: true,
      },
    ]);
    setCustomizingProduct(null);
  };
  const saveEdit = async () => {
    if (!lookupResult || inFlightRef.current || saving) return;
    if (lookupResult.order.status === 'cancelled' || lookupResult.order.status === 'completed') {
      setEditError(
        locale.startsWith('ar')
          ? 'لا يمكن تعديل طلب ملغى أو مكتمل.'
          : 'Cancelled or completed orders cannot be edited.',
      );
      return;
    }
    if (
      ['paid', 'partial', 'partially_paid', 'refunded', 'partially_refunded'].includes(
        lookupResult.bill.paymentStatus,
      )
    ) {
      setEditError(
        locale.startsWith('ar')
          ? 'تعديل الطلبات المدفوعة أو المدفوعة جزئيًا غير مدعوم حاليًا.'
          : 'Editing paid or partially paid orders is not supported yet.',
      );
      return;
    }
    const accepted = await confirm(
        locale.startsWith('ar')
          ? `تأكيد حفظ التغييرات على الفاتورة ${lookupResult.invoiceNumber}؟`
          : `Confirm saving changes to invoice ${lookupResult.invoiceNumber}?`,
        {
          title: locale.startsWith('ar') ? 'تأكيد تعديل الطلب' : 'Confirm order edit',
          confirmLabel: locale.startsWith('ar') ? 'حفظ' : 'Save',
        },
      );
    if (!accepted) return;

    const authorization =
      authorizationOverride ?? (flow.step === 'operation' ? flow.authorization : null);
    if (!authorization) {
      setRenewPinOpen(true);
      return;
    }

    inFlightRef.current = true;
    setSaving(true);
    setEditError(null);
    setSaved(false);
    if (!idempotencyRef.current) {
      idempotencyRef.current =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `secure-edit-${Date.now()}-${lookupResult.order.id}`;
    }

    const existingItems = editLines
      .filter((line) => line.existingId)
      .map((line) => ({
        id: line.existingId!,
        productId: line.productId,
        quantity: line.quantity,
        ...(line.notes !== line.originalNotes
          ? { specialInstructions: line.notes }
          : {}),
        removed: line.removed,
      }));
    const newItems = editLines
      .filter((line) => line.isNew && !line.removed)
      .map((line) => ({
        productId: line.productId,
        quantity: line.quantity,
        specialInstructions: line.notes,
        variantId: line.variantId,
        variantSelection: line.variantSelection,
        addons: line.addons
          .filter((addon) => addon.id !== undefined && addon.id !== null)
          .map((addon) => ({
            id: String(addon.id),
            quantity: addon.quantity ?? 1,
          })),
      }));
    const payload = buildSecureOrderEditPayload(authorization, existingItems, newItems);
    try {
      const response = await api.patch(`/orders/${lookupResult.order.id}/edit`, payload, {
        headers: { 'Idempotency-Key': idempotencyRef.current },
      });
      const result = response.data;
      setSaved(true);
      setEditError(null);
      setAuthorizationOverride(null);
      if (result?.order) {
        const refreshedItems = Array.isArray(result.order.items)
          ? result.order.items
              .filter((item: SecureEditLookupItem) =>
                !['cancelled', 'voided', 'void_adjustment'].includes(item.status ?? ''),
              )
              .map((item: SecureEditLookupItem) => ({
                key: `existing:${item.id}`,
                existingId: String(item.id),
                productId: String(item.product_id ?? ''),
                name: item.product_name ?? item.name ?? '',
                quantity: Number(item.quantity),
                unitPrice: Number(item.unit_price),
                status: item.status,
                notes: item.special_instructions ?? null,
                originalNotes: item.special_instructions ?? null,
                variantId: item.variant_id ?? null,
                variantSelection: item.variant_selection,
                modifierSelection: item.modifier_selection,
                addons: Array.isArray(item.addons)
                  ? item.addons.map((addon) => ({
                      id: addon.id,
                      name: addon.name ?? '',
                      price: addon.price,
                      quantity: addon.quantity,
                    }))
                  : [],
              }))
          : editLines;
        setEditLines(refreshedItems);
      }
      window.dispatchEvent(new Event('flo:order-updated'));
    } catch (error: unknown) {
      const response = (error as {
        response?: { status?: number; data?: { error?: unknown } };
      }).response;
      const message =
        typeof response?.data?.error === 'string'
          ? response.data.error
          : 'The order could not be saved. Please try again.';
      if (response?.status === 403 && /authorization|owner/i.test(message)) {
        setRenewPinOpen(true);
        setEditError(
          locale.startsWith('ar')
            ? 'انتهت صلاحية تفويض المالك. أدخل رقم PIN مرة أخرى للحفظ؛ ستبقى تغييراتك.'
            : 'Owner authorization expired. Enter the PIN again to save; your edits are preserved.',
        );
      } else {
        setEditError(message);
      }
    } finally {
      inFlightRef.current = false;
      setSaving(false);
    }
  };

  const openAction = (operation: OwnerOrderOperation) => {
    setLookupError(null);
    setLookupResult(null);
    setTodayDate(null);
    setEditLines([]);
    setEditError(null);
    setSaved(false);
    setAuthorizationOverride(null);
    idempotencyRef.current = null;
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
      const lookup = response.data as InvoiceLookupResult;
      setLookupResult(lookup);
      if (flow.operation === 'edit') {
        if (
          lookup.order.status === 'cancelled' ||
          lookup.order.status === 'completed' ||
          ['paid', 'partial', 'partially_paid', 'refunded', 'partially_refunded'].includes(
            lookup.bill.paymentStatus,
          )
        ) {
          setEditError(
            locale.startsWith('ar')
              ? 'لا يمكن تعديل هذا الطلب بسبب حالته أو حالة الدفع.'
              : 'This order cannot be edited because of its order or payment status.',
          );
          setEditLines([]);
        } else {
          let sourceItems: SecureEditLookupItem[] = lookup.order.items;
          try {
            const detail = await api.get(`/orders/${lookup.order.id}`);
            const fullOrder = detail.data?.order;
            if (Array.isArray(fullOrder?.items)) {
              sourceItems = fullOrder.items as SecureEditLookupItem[];
            }
          } catch {
            // Lookup items remain sufficient for the editable quantity view.
          }
          setEditLines(
            sourceItems
              .filter((item) => item.status !== 'cancelled' && item.status !== 'voided' && item.status !== 'void_adjustment')
              .map((item: SecureEditLookupItem) => ({
                key: `existing:${item.id}`,
                existingId: String(item.id),
                productId: String(item.product_id ?? item.productId ?? ''),
                name: item.name ?? item.product_name ?? '',
                quantity: Number(item.quantity),
                unitPrice: Number(
                  item.unitPrice ??
                    item.unit_price ??
                    ((item.total ?? 0) / (item.quantity || 1)),
                ),
                status: item.status,
                notes: item.special_instructions ?? item.notes ?? null,
                originalNotes: item.special_instructions ?? item.notes ?? null,
                variantId: item.variant_id ?? null,
                variantSelection: item.variant_selection,
                modifierSelection: item.modifier_selection,
                addons: Array.isArray(item.addons)
                  ? item.addons.map((addon) => ({
                      id: addon.id,
                      name: addon.name ?? '',
                      price: addon.price,
                      quantity: addon.quantity,
                    }))
                  : [],
              })),
          );
          try {
            const productResponse = await api.get('/products?active=1');
            setProducts(
              (productResponse.data?.products ?? productResponse.data ?? []) as Product[],
            );
          } catch {
            setProducts([]);
          }
        }
      }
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
      <OwnerPinAuthorizationModal
        open={renewPinOpen}
        operation="order.edit"
        orderId={lookupResult?.order.id}
        title={locale.startsWith('ar') ? 'تجديد تفويض المالك' : 'Renew Owner authorization'}
        description={
          locale.startsWith('ar')
            ? 'أدخل PIN المالك لتجديد التفويض لنفس الطلب. ستبقى التغييرات غير المحفوظة.'
            : 'Enter the Owner PIN to renew authorization for the same order. Unsaved edits remain.'
        }
        onAuthorized={(renewedAuthorization) => {
          setAuthorizationOverride(renewedAuthorization);
          setRenewPinOpen(false);
        }}
        onClose={() => setRenewPinOpen(false)}
      />

      <Dialog
        open={flow.step === 'operation'}
        onOpenChange={(open) => {
          if (!open) {
            closeAll();
          }
        }}
      >
        {flow.step === 'operation' && (
          <DialogContent
            data-testid="owner-order-operation-modal"
            className="sm:max-w-3xl max-h-[85vh] overflow-y-auto"
          >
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
                  {flow.operation === 'edit' ? (
                    <div className="space-y-3" data-testid="secure-order-edit-lines">
                      {editError && (
                        <p role="alert" className="text-sm font-medium text-red-600">
                          {editError}
                        </p>
                      )}
                      {saved && (
                        <p role="status" className="text-sm font-medium text-green-700">
                          {locale.startsWith('ar')
                            ? 'تم حفظ تعديل الطلب بنجاح.'
                            : 'Order changes saved successfully.'}
                        </p>
                      )}
                      {editLines.filter((line) => !line.removed).length === 0 && (
                        <p className="text-sm text-muted-foreground">
                          {locale.startsWith('ar')
                            ? 'لا توجد منتجات نشطة في التعديل.'
                            : 'No active products remain in this edit.'}
                        </p>
                      )}
                      {editLines.map((line) =>
                        line.removed ? null : (
                          <div
                            key={line.key}
                            className="rounded-lg border p-3 space-y-2"
                            data-testid="secure-order-edit-line"
                          >
                            <div className="flex items-center justify-between gap-3">
                              <div className="min-w-0">
                                <div className="font-medium text-sm truncate">{line.name}</div>
                                {line.status && (
                                  <div className="text-xs text-muted-foreground">
                                    {locale.startsWith('ar') ? 'حالة المطبخ' : 'Kitchen'}: {line.status}
                                    {line.status !== 'pending' &&
                                      ` · ${locale.startsWith('ar') ? 'لا يمكن تغيير المنتج أو الخيارات بعد بدء التحضير' : 'Product/options cannot change after preparation starts'}`}
                                  </div>
                                )}
                              </div>
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                onClick={() => removeLine(line.key)}
                                data-testid="secure-order-edit-remove"
                              >
                                {locale.startsWith('ar') ? 'إزالة' : 'Remove'}
                              </Button>
                            </div>
                            <div className="grid grid-cols-[1fr_auto] gap-2 items-end">
                              <div>
                                <Label>{locale.startsWith('ar') ? 'الكمية' : 'Quantity'}</Label>
                                <Input
                                  type="number"
                                  inputMode="decimal"
                                  min="0.0001"
                                  step="0.001"
                                  value={line.quantity}
                                  onChange={(event) =>
                                    updateLineQuantity(line.key, Number(event.target.value))
                                  }
                                  data-testid="secure-order-edit-quantity"
                                />
                              </div>
                              <div className="text-sm font-semibold pb-2">
                                {fmt(line.quantity * line.unitPrice)}
                              </div>
                            </div>
                            <div>
                              <Label>{locale.startsWith('ar') ? 'ملاحظات الصنف' : 'Item notes'}</Label>
                              <Input
                                value={line.notes ?? ''}
                                maxLength={100}
                                onChange={(event) => updateLineNotes(line.key, event.target.value)}
                                data-testid="secure-order-edit-notes"
                              />
                            </div>
                          </div>
                        ),
                      )}

                      <div className="space-y-2 border-t pt-3">
                        <Label>{locale.startsWith('ar') ? 'إضافة منتج' : 'Add product'}</Label>
                        <Input
                          value={productSearch}
                          onChange={(event) => setProductSearch(event.target.value)}
                          placeholder={locale.startsWith('ar') ? 'ابحث عن منتج' : 'Search products'}
                          data-testid="secure-order-edit-product-search"
                        />
                        <div className="flex max-h-32 flex-wrap gap-2 overflow-y-auto">
                          {products
                            .filter((product) =>
                              product.name
                                .toLowerCase()
                                .includes(productSearch.trim().toLowerCase()),
                            )
                            .slice(0, 30)
                            .map((product) => (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                key={product.id}
                                onClick={() =>
                                  product.variants?.length || product.addon_group_ids?.length
                                    ? setCustomizingProduct(product)
                                    : addProduct(product, 1, [], '', null)
                                }
                                data-testid="secure-order-edit-add-product"
                              >
                                {product.name} · {fmt(product.price)}
                              </Button>
                            ))}
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-2 border-t pt-3 text-sm">
                        <div>
                          <div className="text-muted-foreground">
                            {locale.startsWith('ar') ? 'الإجمالي الأصلي' : 'Original total'}
                          </div>
                          <div className="font-semibold">{fmt(lookupResult.bill.total)}</div>
                        </div>
                        <div>
                          <div className="text-muted-foreground">
                            {locale.startsWith('ar') ? 'الإجمالي المحدث المتوقع' : 'Estimated updated total'}
                          </div>
                          <div className="font-semibold">{fmt(estimated?.total ?? lookupResult.bill.total)}</div>
                        </div>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {locale.startsWith('ar')
                          ? 'الإجمالي النهائي يحسبه الخادم ويطبق الضرائب والرسوم الموجودة.'
                          : 'The final total is calculated by the server using existing taxes and charges.'}
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-1 text-sm">
                      {lookupResult.order.items.map((item) => (
                        <div key={item.id} className="flex justify-between gap-3">
                          <span>{item.name} x {item.quantity}</span>
                          <span>{item.unitPrice} each · {item.total}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
            <div className="flex justify-end gap-2">
              {flow.operation === 'edit' && lookupResult ? (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setLookupResult(null);
                      setEditLines([]);
                      setEditError(null);
                      setSaved(false);
                      setAuthorizationOverride(null);
                      idempotencyRef.current = null;
                    }}
                    disabled={saving}
                  >
                    {locale.startsWith('ar') ? 'تجاهل' : 'Discard'}
                  </Button>
                  <Button
                    type="button"
                    onClick={saveEdit}
                    disabled={saving}
                    data-testid="secure-order-edit-save"
                  >
                    {saving
                      ? tCommon('loading')
                      : locale.startsWith('ar')
                        ? 'حفظ'
                        : 'Save changes'}
                  </Button>
                </>
              ) : (
                <Button type="button" variant="outline" onClick={closeAll}>
                  {tCommon('close')}
                </Button>
              )}
            </div>
          </DialogContent>
        )}
      </Dialog>
      {customizingProduct && lookupResult && (
        <AddonModal
          product={customizingProduct}
          currency={currentTenant?.currency ?? ''}
          country={currentTenant?.country}
          onAdd={addProduct}
          onClose={() => setCustomizingProduct(null)}
        />
      )}
      {ConfirmDialog}
    </>
  );
}
