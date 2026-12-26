'use client';

import { useMemo, useReducer, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Pencil } from 'lucide-react';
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
import type { Addon, Bill, Order, Product, ProductVariant } from '@/lib/types';
import OwnerOrderCancellation from '@/components/pos/OwnerOrderCancellation';
import SecureOrderEditEditor from '@/components/pos/SecureOrderEditEditor';
import {
  buildPaidOrderEditCommitPayload,
  buildPaidOrderEditPreviewPayload,
  buildSecureOrderEditPayload,
  finishSecureEditRequest,
  isStalePaidOrderEditPreview,
  isSupportedSecureEditStatus,
  secureEditLineUnitTotal,
  tryBeginSecureEditRequest,
  type PendingPaidOrderEditPreview,
  type SecureEditLine,
  type SecurePaidOrderEditPreview,
  type UncertainPaidOrderEdit,
} from '@/lib/secure-order-edit';
import { generateBillHtml } from '@/lib/printer/web-print';
import { printerService } from '@/lib/printer/PrinterService';
import type { Language } from '@/lib/i18n/languages';
import { useAuthStore } from '@/store/auth';
import { tenantCan } from '@/lib/permissions';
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

interface SecureEditResponse {
  invoiceNumber?: string;
  order?: Order & { items?: SecureEditLookupItem[] };
  bill?: Bill;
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
  const [cancellationOpen, setCancellationOpen] = useState(false);
  const [todayDate, setTodayDate] = useState<string | null>(null);
  const [editLines, setEditLines] = useState<SecureEditLine[]>([]);
  const [editError, setEditError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [renewPinOpen, setRenewPinOpen] = useState(false);
  const [authorizationOverride, setAuthorizationOverride] = useState<string | null>(null);
  const [financialPreview, setFinancialPreview] = useState<PendingPaidOrderEditPreview | null>(
    null,
  );
  const [uncertainPaidEdit, setUncertainPaidEdit] = useState<UncertainPaidOrderEdit | null>(null);
  const [pendingLookupOrderId, setPendingLookupOrderId] = useState<string | null>(null);
  const [productSearch, setProductSearch] = useState('');
  const [products, setProducts] = useState<Product[]>([]);
  const [customizingProduct, setCustomizingProduct] = useState<Product | null>(null);
  const [customizingLine, setCustomizingLine] = useState<SecureEditLine | null>(null);
  const [savedReceiptBill, setSavedReceiptBill] = useState<Bill | null>(null);
  const [receiptPreviewHtml, setReceiptPreviewHtml] = useState<string | null>(null);
  const [printingReceipt, setPrintingReceipt] = useState(false);
  const [printFeedback, setPrintFeedback] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const unresolvedPaidEditsRef = useRef(new Map<string, UncertainPaidOrderEdit>());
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
      .reduce((sum, line) => sum + line.quantity * secureEditLineUnitTotal(line), 0);
    const originalSubtotal = Number(lookupResult.bill.subtotal || 0);
    const discount = Number(lookupResult.bill.discountAmount || 0);
    const tax =
      originalSubtotal > 0
        ? Number(lookupResult.bill.taxAmount || 0) * (subtotal / originalSubtotal)
        : Number(lookupResult.bill.taxAmount || 0);
    const charges =
      Number(lookupResult.bill.total || 0) -
      originalSubtotal -
      Number(lookupResult.bill.taxAmount || 0) +
      discount;
    return {
      subtotal,
      total: Math.max(0, subtotal - Math.min(discount, subtotal) + tax + charges),
    };
  }, [editLines, lookupResult]);
  const paidEditCandidate = Boolean(
    lookupResult?.order.status === 'completed' && lookupResult.bill.paymentStatus === 'paid',
  );
  const currentEditIsUncertain =
    !!lookupResult && uncertainPaidEdit?.orderId === lookupResult.order.id;

  const closeAll = () => {
    setLookupError(null);
    setLookupResult(null);
    setTodayDate(null);
    setEditLines([]);
    setEditError(null);
    setSaved(false);
    setFinancialPreview(null);
    setUncertainPaidEdit(null);
    setPendingLookupOrderId(null);
    setAuthorizationOverride(null);
    setRenewPinOpen(false);
    setCustomizingProduct(null);
    setCustomizingLine(null);
    setSavedReceiptBill(null);
    setReceiptPreviewHtml(null);
    setPrintFeedback(null);
    idempotencyRef.current = null;
    dispatch({ type: 'operation-closed' });
  };

  const invalidateEditPreview = () => {
    setFinancialPreview(null);
    setSaved(false);
    setSavedReceiptBill(null);
    setReceiptPreviewHtml(null);
    setPrintFeedback(null);
    idempotencyRef.current = null;
  };

  const updateLineQuantity = (key: string, quantity: number) => {
    if (!Number.isFinite(quantity) || quantity <= 0) return;
    invalidateEditPreview();
    setEditLines((lines) => lines.map((line) => (line.key === key ? { ...line, quantity } : line)));
  };

  const updateLineNotes = (key: string, notes: string) => {
    invalidateEditPreview();
    setEditLines((lines) =>
      lines.map((line) => (line.key === key ? { ...line, notes: notes || null } : line)),
    );
  };

  const removeLine = (key: string) => {
    invalidateEditPreview();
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
    invalidateEditPreview();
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

  const ensureIdempotencyKey = () => {
    if (!idempotencyRef.current) {
      idempotencyRef.current =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `secure-edit-${Date.now()}-${lookupResult?.order.id ?? 'order'}`;
    }
    return idempotencyRef.current;
  };

  const customizeExistingLine = (line: SecureEditLine) => {
    const product = products.find((candidate) => String(candidate.id) === String(line.productId));
    if (!product) {
      setEditError(
        locale.startsWith('ar')
          ? 'تعذر تحميل خيارات هذا المنتج.'
          : 'Options could not be loaded for this product.',
      );
      return;
    }
    setCustomizingLine(line);
    setCustomizingProduct(product);
  };

  const saveCustomizedLine = (
    product: Product,
    quantity: number,
    addons: Addon[],
    specialInstructions: string,
    variant: ProductVariant | null,
  ) => {
    if (!customizingLine) {
      addProduct(product, quantity, addons, specialInstructions, variant);
      return;
    }
    const targetKey = customizingLine.key;
    invalidateEditPreview();
    setEditLines((lines) =>
      lines.map((line) =>
        line.key === targetKey
          ? {
              ...line,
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
              optionsEdited: true,
            }
          : line,
      ),
    );
    setCustomizingLine(null);
    setCustomizingProduct(null);
  };

  const buildCurrentEditPayload = (authorization: string) => {
    const existingItems = editLines
      .filter((line) => line.existingId)
      .map((line) => ({
        id: line.existingId!,
        productId: line.productId,
        quantity: line.quantity,
        ...(line.notes !== line.originalNotes || line.optionsEdited
          ? { specialInstructions: line.notes }
          : {}),
        ...(line.optionsEdited
          ? {
              variantId: line.variantId ?? null,
              variantSelection: line.variantSelection ?? null,
              modifierSelection: line.modifierSelection ?? null,
              addons: line.addons
                .filter((addon) => addon.id !== undefined && addon.id !== null)
                .map((addon) => ({
                  id: String(addon.id),
                  quantity: addon.quantity ?? 1,
                })),
            }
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
    return buildSecureOrderEditPayload(authorization, existingItems, newItems);
  };

  const printUpdatedReceipt = async (billToPrint: Bill, auto = false) => {
    if (!currentTenant || printingReceipt) return;
    setPrintingReceipt(true);
    setPrintFeedback(null);
    const reservedWindow = !auto ? printerService.reserveBrowserPrintWindow() : undefined;
    try {
      const { usePrinterStore } = await import('@/hooks/usePrinter');
      const printerState = usePrinterStore.getState();
      if (auto && !printerState.hardwarePrinter && !printerService.isConnected) {
        return;
      }
      await printerState.printBill(billToPrint, currentTenant, { isEdited: true }, reservedWindow);
      setPrintFeedback(
        locale.startsWith('ar')
          ? 'تم إرسال الإيصال المعدّل (متغير) للطباعة.'
          : 'Updated receipt (متغير) sent to printer.',
      );
    } catch {
      if (reservedWindow && !reservedWindow.closed) reservedWindow.close();
      setPrintFeedback(
        locale.startsWith('ar')
          ? 'تم حفظ التعديل، لكن تعذرت الطباعة التلقائية. يمكنك إعادة الطباعة أو عرض المعاينة أدناه.'
          : 'Changes saved, but automatic printing failed. Use Print receipt or the preview below.',
      );
    } finally {
      setPrintingReceipt(false);
    }
  };

  const applyEditResponse = (result: unknown) => {
    const response = result as SecureEditResponse | null;
    setSaved(true);
    setEditError(null);
    setFinancialPreview(null);
    setAuthorizationOverride(null);
    idempotencyRef.current = null;
    if (response?.order) {
      const refreshedItems = Array.isArray(response.order.items)
        ? response.order.items
            .filter(
              (item) =>
                !['cancelled', 'voided', 'void_adjustment', 'refunded'].includes(item.status ?? ''),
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
      const updatedOrderWithFlag: Order = {
        ...response.order,
        is_edited: true,
      };
      const billForPrint: Bill | null = response.bill
        ? {
            ...response.bill,
            is_edited: true,
            order: updatedOrderWithFlag,
          }
        : lookupResult
          ? {
              id: Number(lookupResult.bill.id) || 0,
              bill_number: response.invoiceNumber ?? lookupResult.invoiceNumber,
              order_id: Number(response.order.id) || Number(lookupResult.order.id),
              subtotal: Number(response.order.subtotal ?? lookupResult.bill.subtotal),
              tax_amount: Number(response.order.tax_amount ?? lookupResult.bill.taxAmount),
              discount_amount: Number(
                response.order.discount_amount ?? lookupResult.bill.discountAmount,
              ),
              service_charge: Number(response.order.service_charge ?? 0),
              delivery_charge: Number(response.order.delivery_charge ?? 0),
              packaging_charge: Number(response.order.packaging_charge ?? 0),
              total: Number(response.order.total ?? lookupResult.bill.total),
              paid_amount: Number(lookupResult.bill.paidAmount),
              balance: Number(lookupResult.bill.balance),
              payment_status: lookupResult.bill.paymentStatus as Bill['payment_status'],
              payment_details: null,
              is_edited: true,
              order: updatedOrderWithFlag,
            }
          : null;
      setSavedReceiptBill(billForPrint);
      if (billForPrint && currentTenant) {
        try {
          const html = generateBillHtml(billForPrint, currentTenant, {
            isEdited: true,
            showLargeOrderNumber: true,
            language: (locale.startsWith('ar') ? 'ar' : 'en') as Language,
          });
          setReceiptPreviewHtml(html);
        } catch {
          setReceiptPreviewHtml(null);
        }
        void printUpdatedReceipt(billForPrint, true);
      }
      setLookupResult((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          order: {
            ...prev.order,
            status: response.order?.status ?? prev.order.status,
            items: refreshedItems.map((line) => ({
              id: line.existingId ?? line.key,
              name: line.name,
              quantity: line.quantity,
              unitPrice: line.unitPrice,
              total: line.quantity * line.unitPrice,
              status: line.status ?? 'pending',
            })),
          },
          bill: response.bill
            ? {
                ...prev.bill,
                subtotal: Number(response.bill.subtotal ?? prev.bill.subtotal),
                discountAmount: Number(response.bill.discount_amount ?? prev.bill.discountAmount),
                taxAmount: Number(response.bill.tax_amount ?? prev.bill.taxAmount),
                total: Number(response.bill.total ?? prev.bill.total),
                paidAmount: Number(response.bill.paid_amount ?? prev.bill.paidAmount),
                balance: Number(response.bill.balance ?? prev.bill.balance),
                paymentStatus: response.bill.payment_status ?? prev.bill.paymentStatus,
              }
            : {
                ...prev.bill,
                subtotal: Number(response.order?.subtotal ?? prev.bill.subtotal),
                discountAmount: Number(response.order?.discount_amount ?? prev.bill.discountAmount),
                taxAmount: Number(response.order?.tax_amount ?? prev.bill.taxAmount),
                total: Number(response.order?.total ?? prev.bill.total),
              },
        };
      });
    }
    window.dispatchEvent(new Event('flo:order-updated'));
  };

  const handleEditRequestError = (error: unknown, pendingPreview?: PendingPaidOrderEditPreview) => {
    const response = (
      error as {
        response?: {
          status?: number;
          data?: { error?: unknown; code?: unknown };
        };
      }
    ).response;
    const message =
      typeof response?.data?.error === 'string'
        ? response.data.error
        : locale.startsWith('ar')
          ? 'تعذر حفظ تعديل الطلب.'
          : 'The order could not be saved.';
    const errorCode = response?.data?.code;
    if (response?.status === 403 && /authorization|owner/i.test(message)) {
      setFinancialPreview(null);
      setRenewPinOpen(true);
      setEditError(
        locale.startsWith('ar')
          ? 'انتهت صلاحية تفويض المالك. أدخل رقم PIN مرة أخرى؛ ستبقى تغييراتك.'
          : 'Owner authorization expired. Enter the PIN again; your edits are preserved.',
      );
      return;
    }
    if (isStalePaidOrderEditPreview(errorCode)) {
      setFinancialPreview(null);
      setEditError(
        locale.startsWith('ar')
          ? 'تغير الطلب أو المبلغ منذ المعاينة. راجع التغييرات وأعد المعاينة قبل الحفظ.'
          : 'The order or amount changed after preview. Review the edits and preview again before saving.',
      );
      return;
    }
    if (pendingPreview && (!response || (response.status ?? 0) >= 500)) {
      const uncertain = {
        orderId: pendingPreview.orderId,
        sequenceNumber: flow.step === 'operation' ? flow.invoiceNumber : '',
        originalTotal: pendingPreview.originalTotal,
        updatedTotal: pendingPreview.updatedTotal,
        adjustmentType: pendingPreview.adjustment.type,
        verifiedUnchanged: false,
      };
      unresolvedPaidEditsRef.current.set(uncertain.orderId, uncertain);
      setUncertainPaidEdit(uncertain);
      setEditError(
        locale.startsWith('ar')
          ? 'تعذر تأكيد نتيجة الحفظ. لا تحصّل المبلغ أو ترده مرة أخرى. أعد البحث عن الفاتورة وتحقق من حالتها أولاً.'
          : 'The save outcome could not be confirmed. Do not collect or return the cash again. Look up the invoice and verify its status first.',
      );
      return;
    }
    if (errorCode === 'UNSUPPORTED_PAID_ORDER') {
      setEditError(
        locale.startsWith('ar')
          ? 'يمكن تعديل الفاتورة المدفوعة نقدًا فقط عندما تكون فاتورة واحدة مكتملة بلا مدفوعات أو مردودات سابقة.'
          : 'Only a fully paid, single-bill cash order with no previous refunds can be edited.',
      );
      return;
    }
    if (errorCode === 'PAID_ORDER_ALREADY_CORRECTED') {
      setEditError(
        locale.startsWith('ar')
          ? 'تم إجراء التعديل المسموح لهذه الفاتورة من قبل.'
          : 'This invoice has already had its permitted correction.',
      );
      return;
    }
    if (errorCode === 'cash_session_required') {
      setEditError(
        locale.startsWith('ar')
          ? 'يلزم فتح جلسة نقدية قبل إجراء هذا التعديل.'
          : 'An open cash session is required for this adjustment.',
      );
      return;
    }
    setEditError(message);
  };

  const saveEdit = async () => {
    if (!lookupResult || saving || !tryBeginSecureEditRequest(inFlightRef)) return;
    if (!isSupportedSecureEditStatus(lookupResult.order.status, lookupResult.bill.paymentStatus)) {
      finishSecureEditRequest(inFlightRef);
      setEditError(
        locale.startsWith('ar')
          ? 'لا يمكن تعديل هذا الطلب بسبب حالته أو حالة الدفع.'
          : 'This order cannot be edited because of its order or payment status.',
      );
      return;
    }
    if (unresolvedPaidEditsRef.current.has(lookupResult.order.id)) {
      finishSecureEditRequest(inFlightRef);
      setEditError(
        locale.startsWith('ar')
          ? 'تحقق من نتيجة الطلب السابق قبل بدء تعديل آخر.'
          : 'Resolve the previous request outcome before starting another edit.',
      );
      return;
    }

    const authorization =
      authorizationOverride ?? (flow.step === 'operation' ? flow.authorization : null);
    if (!authorization) {
      finishSecureEditRequest(inFlightRef);
      setRenewPinOpen(true);
      return;
    }

    setSaving(true);
    setEditError(null);
    setSaved(false);
    try {
      const paidOrder = lookupResult.order.status === 'completed';
      if (!paidOrder) {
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
      }

      const payload = buildCurrentEditPayload(authorization);
      const idempotencyKey = ensureIdempotencyKey();
      if (paidOrder) {
        const response = await api.patch(
          `/orders/${lookupResult.order.id}/edit`,
          buildPaidOrderEditPreviewPayload(payload),
          { headers: { 'Idempotency-Key': idempotencyKey } },
        );
        const preview = response.data as SecurePaidOrderEditPreview;
        if (
          preview?.preview !== true ||
          !preview.previewFingerprint ||
          !['collect', 'refund', 'none'].includes(preview.adjustment?.type)
        ) {
          throw new Error('The server returned an invalid paid-order preview.');
        }
        setFinancialPreview({ ...preview, payload });
      } else {
        const response = await api.patch(`/orders/${lookupResult.order.id}/edit`, payload, {
          headers: { 'Idempotency-Key': idempotencyKey },
        });
        applyEditResponse(response.data);
      }
    } catch (error: unknown) {
      handleEditRequestError(error);
    } finally {
      finishSecureEditRequest(inFlightRef);
      setSaving(false);
    }
  };

  const confirmPaidEdit = async () => {
    if (!lookupResult || !financialPreview || saving || !tryBeginSecureEditRequest(inFlightRef)) {
      return;
    }
    setSaving(true);
    setEditError(null);
    try {
      const response = await api.patch(
        `/orders/${lookupResult.order.id}/edit`,
        buildPaidOrderEditCommitPayload(financialPreview.payload, financialPreview),
        { headers: { 'Idempotency-Key': ensureIdempotencyKey() } },
      );
      applyEditResponse(response.data);
    } catch (error: unknown) {
      handleEditRequestError(error, financialPreview);
    } finally {
      finishSecureEditRequest(inFlightRef);
      setSaving(false);
    }
  };

  const allowRetryAfterManualResolution = async () => {
    if (!uncertainPaidEdit || !lookupResult) return;
    const unchanged =
      Math.abs(Number(lookupResult.bill.total) - uncertainPaidEdit.originalTotal) < 0.005;
    if (
      !unchanged ||
      !uncertainPaidEdit.verifiedUnchanged ||
      uncertainPaidEdit.adjustmentType === 'none'
    ) {
      return;
    }
    const verified = await confirm(
      locale.startsWith('ar')
        ? 'تحققت من الفاتورة ومن عدم تحصيل أو رد أي مبلغ في المحاولة السابقة. هل تريد السماح بمعاينة جديدة؟'
        : 'I verified the invoice is unchanged and no cash was collected or returned for the previous request. Allow a new preview?',
      {
        title: locale.startsWith('ar')
          ? 'تأكيد نتيجة المحاولة السابقة'
          : 'Resolve previous request',
        confirmLabel: locale.startsWith('ar') ? 'تم التحقق' : 'I verified',
      },
    );
    if (!verified) return;
    unresolvedPaidEditsRef.current.delete(uncertainPaidEdit.orderId);
    setUncertainPaidEdit(null);
    setFinancialPreview(null);
    setEditError(
      locale.startsWith('ar')
        ? 'يمكنك الآن مراجعة التغييرات وطلب معاينة جديدة.'
        : 'You can now review the edits and request a new preview.',
    );
    idempotencyRef.current = null;
  };

  const openAction = (operation: OwnerOrderOperation) => {
    setLookupError(null);
    setLookupResult(null);
    setTodayDate(null);
    setEditLines([]);
    setEditError(null);
    setSaved(false);
    setFinancialPreview(null);
    setUncertainPaidEdit(null);
    setPendingLookupOrderId(null);
    setAuthorizationOverride(null);
    idempotencyRef.current = null;
    dispatch({ type: 'open', operation });
  };
  const lookupInvoice = async () => {
    if (flow.step !== 'operation' || lookupLoading) return;
    const sequenceNumber = flow.invoiceNumber.trim();
    if (!/^[0-9]+$/.test(sequenceNumber) || /^0+$/.test(sequenceNumber)) {
      setLookupError(
        locale.startsWith('ar')
          ? 'أدخل رقم تسلسلي موجبًا يحتوي على أرقام فقط.'
          : 'Enter a positive numeric invoice sequence number.',
      );
      return;
    }
    setPendingLookupOrderId(
      [...unresolvedPaidEditsRef.current.values()].find(
        (pending) => pending.sequenceNumber === sequenceNumber,
      )?.orderId ?? null,
    );
    setLookupLoading(true);
    setLookupError(null);
    setLookupResult(null);
    setFinancialPreview(null);
    setUncertainPaidEdit(null);
    try {
      const response = await api.post('/owner-pin/lookup-invoice', {
        authorization: authorizationOverride ?? flow.authorization,
        sequenceNumber,
        operation: operationNames[flow.operation],
      });
      const lookup = response.data as InvoiceLookupResult;
      setPendingLookupOrderId(null);
      setLookupResult(lookup);
      if (flow.operation === 'edit') {
        const unresolved = unresolvedPaidEditsRef.current.get(lookup.order.id);
        const previousCommitApplied =
          !!unresolved && Math.abs(Number(lookup.bill.total) - unresolved.updatedTotal) < 0.005;
        if (unresolved) {
          if (previousCommitApplied) {
            unresolvedPaidEditsRef.current.delete(lookup.order.id);
            setUncertainPaidEdit(null);
            setSaved(true);
            setEditError(null);
            window.dispatchEvent(new Event('flo:order-updated'));
          } else {
            const verifiedUnchanged =
              Math.abs(Number(lookup.bill.total) - unresolved.originalTotal) < 0.005;
            const checked = { ...unresolved, verifiedUnchanged };
            unresolvedPaidEditsRef.current.set(lookup.order.id, checked);
            setUncertainPaidEdit(checked);
            setEditError(
              locale.startsWith('ar')
                ? 'لا تزال نتيجة المحاولة السابقة غير مؤكدة. تحقق من الفاتورة وحركة النقد قبل المتابعة.'
                : 'The previous request is still unresolved. Verify the invoice and cash movement before continuing.',
            );
          }
        }
        if (
          !previousCommitApplied &&
          !isSupportedSecureEditStatus(lookup.order.status, lookup.bill.paymentStatus)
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
              .filter(
                (item) =>
                  !['cancelled', 'voided', 'void_adjustment', 'refunded'].includes(
                    item.status ?? '',
                  ),
              )
              .map((item: SecureEditLookupItem) => ({
                key: `existing:${item.id}`,
                existingId: String(item.id),
                productId: String(item.product_id ?? item.productId ?? ''),
                name: item.name ?? item.product_name ?? '',
                quantity: Number(item.quantity),
                unitPrice: Number(
                  item.unitPrice ?? item.unit_price ?? (item.total ?? 0) / (item.quantity || 1),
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
      const response = (
        error as {
          response?: { status?: number; data?: { error?: unknown } };
        }
      ).response;
      const message =
        typeof response?.data?.error === 'string'
          ? response.data.error
          : locale.startsWith('ar')
            ? 'فشل البحث عن الفاتورة. حاول مرة أخرى.'
            : 'Invoice lookup failed. Try again.';
      if (response?.status === 403 && /authorization|owner/i.test(message)) {
        setRenewPinOpen(true);
        setLookupError(
          locale.startsWith('ar')
            ? 'انتهت صلاحية التفويض. أدخل PIN المالك ثم أعد البحث.'
            : 'Authorization expired. Enter the Owner PIN, then look up the invoice again.',
        );
      } else {
        setLookupError(message);
      }
    } finally {
      setLookupLoading(false);
    }
  };

  return (
    <>
      <div className="flex shrink-0 items-center gap-1" data-testid="owner-order-actions">
        <Button
          type="button"
          size="sm"
          variant="default"
          data-testid="owner-order-edit-button"
          className="font-semibold shadow-sm"
          onClick={() => openAction('edit')}
        >
          <Pencil aria-hidden="true" />
          {tOrders('editItemTitle', { name: tAudit('entity.order') })}
        </Button>
        {tenantCan(currentTenant, 'orders.cancel.owner-approved') && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="owner-order-cancel-button"
            onClick={() => {
              if (flow.step !== 'closed') closeAll();
              setCancellationOpen(true);
            }}
          >
            {tOrders('cancel')}
          </Button>
        )}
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
        orderId={
          lookupResult?.order.id ?? uncertainPaidEdit?.orderId ?? pendingLookupOrderId ?? undefined
        }
        title={locale.startsWith('ar') ? 'تجديد تفويض المالك' : 'Renew Owner authorization'}
        description={
          locale.startsWith('ar')
            ? 'أدخل PIN المالك لتجديد التفويض لنفس الطلب. ستبقى التغييرات غير المحفوظة.'
            : 'Enter the Owner PIN to renew authorization for the same order. Unsaved edits remain.'
        }
        onAuthorized={(renewedAuthorization) => {
          setAuthorizationOverride(renewedAuthorization);
          setEditError(null);
          setLookupError(null);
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
              <DialogDescription>
                {locale.startsWith('ar')
                  ? 'ابحث عن فاتورة اليوم لمراجعة عناصر الطلب وتعديلها.'
                  : "Look up today's invoice to review and edit its items."}
              </DialogDescription>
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
                  setEditError(null);
                  setEditLines([]);
                  setSaved(false);
                  setFinancialPreview(null);
                  setUncertainPaidEdit(null);
                  setPendingLookupOrderId(null);
                  idempotencyRef.current = null;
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
                {lookupLoading
                  ? tCommon('loading')
                  : locale.startsWith('ar')
                    ? 'بحث عن الفاتورة'
                    : 'Find invoice'}
              </Button>
              {lookupError && (
                <p role="alert" className="text-sm font-medium text-red-600">
                  {lookupError}
                </p>
              )}
              {lookupResult && (
                <div
                  className="space-y-3 rounded-md border p-3"
                  data-testid="owner-order-invoice-result"
                >
                  <div className="grid grid-cols-2 gap-2 text-sm">
                    <div>
                      <span className="font-medium">Invoice:</span> {lookupResult.invoiceNumber}
                    </div>
                    <div>
                      <span className="font-medium">Status:</span> {lookupResult.order.status}
                    </div>
                    <div>
                      <span className="font-medium">Date:</span> {lookupResult.order.date}
                    </div>
                    <div>
                      <span className="font-medium">Payment:</span>{' '}
                      {lookupResult.bill.paymentStatus}
                    </div>
                  </div>
                  {flow.operation === 'edit' ? (
                    <SecureOrderEditEditor
                      locale={locale}
                      lines={editLines}
                      editError={editError}
                      saved={saved}
                      paidEditCandidate={paidEditCandidate}
                      originalTotal={lookupResult.bill.total}
                      estimatedTotal={estimated?.total ?? lookupResult.bill.total}
                      preview={financialPreview}
                      uncertain={currentEditIsUncertain}
                      productSearch={productSearch}
                      products={products}
                      saving={saving}
                      formatCurrency={fmt}
                      onQuantityChange={updateLineQuantity}
                      onNotesChange={updateLineNotes}
                      onCustomizeLine={customizeExistingLine}
                      onRemove={removeLine}
                      onProductSearchChange={setProductSearch}
                      onSelectProduct={(product) => {
                        setCustomizingLine(null);
                        if (product.variants?.length || product.addon_group_ids?.length) {
                          setCustomizingProduct(product);
                        } else {
                          addProduct(product, 1, [], '', null);
                        }
                      }}
                    />
                  ) : (
                    <div className="space-y-1 text-sm">
                      {lookupResult.order.items.map((item) => (
                        <div key={item.id} className="flex justify-between gap-3">
                          <span>
                            {item.name} x {item.quantity}
                          </span>
                          <span>
                            {item.unitPrice} each · {item.total}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {saved && (receiptPreviewHtml || printFeedback) && (
                <div
                  className="space-y-2 rounded-md border p-3"
                  data-testid="secure-order-edit-receipt-preview"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold">
                      {locale.startsWith('ar')
                        ? 'معاينة الإيصال المعدّل (متغير)'
                        : 'Updated receipt preview (متغير)'}
                    </span>
                    {savedReceiptBill && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={printingReceipt}
                        onClick={() => void printUpdatedReceipt(savedReceiptBill, false)}
                        data-testid="secure-order-edit-print-receipt"
                      >
                        {printingReceipt
                          ? tCommon('loading')
                          : locale.startsWith('ar')
                            ? 'طباعة الإيصال'
                            : 'Print receipt'}
                      </Button>
                    )}
                  </div>
                  {printFeedback && (
                    <p role="status" className="text-xs text-muted-foreground">
                      {printFeedback}
                    </p>
                  )}
                  {receiptPreviewHtml && (
                    <iframe
                      title={
                        locale.startsWith('ar') ? 'معاينة الإيصال المعدّل' : 'Updated receipt preview'
                      }
                      srcDoc={receiptPreviewHtml}
                      className="h-80 w-full rounded border bg-white"
                      sandbox="allow-same-origin"
                    />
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
                      setFinancialPreview(null);
                      setUncertainPaidEdit(null);
                      setAuthorizationOverride(null);
                      idempotencyRef.current = null;
                    }}
                    disabled={saving}
                  >
                    {locale.startsWith('ar') ? 'تجاهل' : 'Discard'}
                  </Button>
                  {currentEditIsUncertain &&
                  uncertainPaidEdit?.verifiedUnchanged &&
                  uncertainPaidEdit.adjustmentType !== 'none' ? (
                    <Button
                      type="button"
                      onClick={allowRetryAfterManualResolution}
                      disabled={saving}
                      data-testid="secure-order-edit-resolve-outcome"
                    >
                      {locale.startsWith('ar')
                        ? 'تحققت من عدم تحصيل أو رد النقد'
                        : 'I verified no cash was exchanged'}
                    </Button>
                  ) : financialPreview && !currentEditIsUncertain ? (
                    <Button
                      type="button"
                      onClick={confirmPaidEdit}
                      disabled={saving || saved}
                      data-testid="secure-order-edit-confirm-financial"
                    >
                      {saving
                        ? tCommon('loading')
                        : financialPreview.adjustment.type === 'collect'
                          ? locale.startsWith('ar')
                            ? 'تم التحصيل، تأكيد وحفظ'
                            : 'Collected — confirm and save'
                          : financialPreview.adjustment.type === 'refund'
                            ? locale.startsWith('ar')
                              ? 'تم رد المبلغ، تأكيد وحفظ'
                              : 'Returned — confirm and save'
                            : locale.startsWith('ar')
                              ? 'تأكيد وحفظ التعديل'
                              : 'Confirm and save edit'}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      onClick={saveEdit}
                      disabled={saving || saved || currentEditIsUncertain}
                      data-testid="secure-order-edit-save"
                    >
                      {saving
                        ? tCommon('loading')
                        : locale.startsWith('ar')
                          ? 'حفظ'
                          : 'Save changes'}
                    </Button>
                  )}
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
      <OwnerOrderCancellation open={cancellationOpen} onClose={() => setCancellationOpen(false)} />
      {customizingProduct && lookupResult && (
        <AddonModal
          product={customizingProduct}
          currency={currentTenant?.currency ?? ''}
          country={currentTenant?.country}
          initialQuantity={customizingLine ? customizingLine.quantity : 1}
          initialVariant={
            customizingLine?.variantId
              ? (customizingProduct.variants?.find(
                  (v) => String(v.id) === String(customizingLine.variantId),
                ) ?? null)
              : null
          }
          initialAddons={
            customizingLine
              ? customizingLine.addons.map((addon) => ({
                  id: String(addon.id ?? ''),
                  name: addon.name,
                  price: Number(addon.price ?? 0),
                  quantity: Number(addon.quantity ?? 1),
                  addon_group_id: '',
                  track_inventory: false,
                  stock_quantity: 0,
                  low_stock_threshold: 0,
                  is_active: true,
                  sort_order: 0,
                }))
              : []
          }
          initialInstructions={customizingLine?.notes ?? ''}
          mode={customizingLine ? 'edit' : 'add'}
          onAdd={saveCustomizedLine}
          onClose={() => {
            setCustomizingLine(null);
            setCustomizingProduct(null);
          }}
        />
      )}
      {ConfirmDialog}
    </>
  );
}
