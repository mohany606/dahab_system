export interface SecureEditExistingItem {
  id: string | number;
  productId: string;
  quantity: number;
  specialInstructions?: string | null;
  variantId?: string | null;
  variantSelection?: unknown;
  modifierSelection?: unknown;
  addons?: Array<{ id?: string | number | null; quantity?: number }> | null;
  removed?: boolean;
}

export interface SecureEditNewItem {
  productId: string;
  quantity: number;
  specialInstructions?: string | null;
  variantId?: string | null;
  variantSelection?: unknown;
  modifierSelection?: unknown;
  addons?: Array<{ id: string; quantity?: number }>;
}

export interface SecurePaidOrderEditPreview {
  preview: true;
  orderId: string;
  invoiceNumber: string;
  originalTotal: number;
  updatedTotal: number;
  adjustment: {
    type: 'collect' | 'refund' | 'none';
    amount: number;
    amountMinor: number;
    currency: string;
  };
  previewFingerprint: string;
}

export interface SecureEditLine {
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
  optionsEdited?: boolean;
  removed?: boolean;
  isNew?: boolean;
}

export function secureEditLineUnitTotal(
  line: Pick<SecureEditLine, 'unitPrice' | 'addons'>,
): number {
  const addonsPerUnit = (line.addons ?? []).reduce(
    (sum, addon) => sum + Number(addon.price || 0) * Number(addon.quantity ?? 1),
    0,
  );
  return Number(line.unitPrice || 0) + addonsPerUnit;
}

export function secureEditLineVariantName(variantSelection: unknown): string | null {
  if (!variantSelection || typeof variantSelection !== 'object') return null;
  const candidate =
    (variantSelection as { name?: unknown; label?: unknown }).name ??
    (variantSelection as { label?: unknown }).label;
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : null;
}

export interface PendingPaidOrderEditPreview extends SecurePaidOrderEditPreview {
  payload: ReturnType<typeof buildSecureOrderEditPayload>;
}

export interface UncertainPaidOrderEdit {
  orderId: string;
  sequenceNumber: string;
  originalTotal: number;
  updatedTotal: number;
  adjustmentType: SecurePaidOrderEditPreview['adjustment']['type'];
  verifiedUnchanged?: boolean;
}

export type SecureEditRequestLock = { current: boolean };

export function isSupportedSecureEditStatus(orderStatus: string, paymentStatus: string): boolean {
  if (orderStatus === 'completed') return paymentStatus === 'paid';
  return !['cancelled', 'voided'].includes(orderStatus) && paymentStatus === 'unpaid';
}

export function isStalePaidOrderEditPreview(errorCode: unknown): boolean {
  return errorCode === 'PAID_ORDER_PREVIEW_STALE';
}

export function buildPaidOrderEditPreviewPayload(
  payload: ReturnType<typeof buildSecureOrderEditPayload>,
): ReturnType<typeof buildSecureOrderEditPayload> & { preview: true } {
  return { ...payload, preview: true };
}

export function buildPaidOrderEditCommitPayload(
  payload: ReturnType<typeof buildSecureOrderEditPayload>,
  preview: SecurePaidOrderEditPreview,
): ReturnType<typeof buildSecureOrderEditPayload> & {
  financial_confirmation: {
    confirmed: true;
    type: SecurePaidOrderEditPreview['adjustment']['type'];
    amountMinor: number;
    previewFingerprint: string;
  };
} {
  return {
    ...payload,
    financial_confirmation: {
      confirmed: true,
      type: preview.adjustment.type,
      amountMinor: preview.adjustment.amountMinor,
      previewFingerprint: preview.previewFingerprint,
    },
  };
}

export function getPaidOrderAdjustmentMessage(
  locale: string,
  type: SecurePaidOrderEditPreview['adjustment']['type'],
  amount: string,
): string {
  if (locale.startsWith('ar')) {
    if (type === 'collect') return `يجب تحصيل مبلغ إضافي قدره ${amount} جنيه`;
    if (type === 'refund') return `يجب رد مبلغ قدره ${amount} جنيه`;
    return 'لا يوجد فرق في المبلغ';
  }
  if (type === 'collect') return `Collect an additional ${amount}`;
  if (type === 'refund') return `Return ${amount}`;
  return 'No amount difference';
}

export function tryBeginSecureEditRequest(lock: SecureEditRequestLock): boolean {
  if (lock.current) return false;
  lock.current = true;
  return true;
}

export function finishSecureEditRequest(lock: SecureEditRequestLock): void {
  lock.current = false;
}

export function buildSecureOrderEditPayload(
  authorization: string,
  existingItems: SecureEditExistingItem[],
  newItems: SecureEditNewItem[],
): {
  authorization: string;
  items: Array<Record<string, unknown>>;
} {
  const items: Array<Record<string, unknown>> = [];

  for (const item of existingItems) {
    if (item.removed) continue;
    const payload: Record<string, unknown> = {
      id: String(item.id),
      quantity: item.quantity,
    };
    if (item.specialInstructions !== undefined) {
      payload.special_instructions = item.specialInstructions;
    }
    if (item.variantId !== undefined) payload.variant_id = item.variantId;
    if (item.variantSelection !== undefined) {
      payload.variant_selection = item.variantSelection;
    }
    if (item.modifierSelection !== undefined) {
      payload.modifier_selection = item.modifierSelection;
    }
    if (item.addons !== undefined) payload.addons = item.addons;
    items.push(payload);
  }

  for (const item of newItems) {
    const payload: Record<string, unknown> = {
      product_id: item.productId,
      quantity: item.quantity,
    };
    if (item.specialInstructions !== undefined) {
      payload.special_instructions = item.specialInstructions;
    }
    if (item.variantId !== undefined) payload.variant_id = item.variantId;
    if (item.variantSelection !== undefined) {
      payload.variant_selection = item.variantSelection;
    }
    if (item.modifierSelection !== undefined) {
      payload.modifier_selection = item.modifierSelection;
    }
    if (item.addons !== undefined) payload.addons = item.addons;
    items.push(payload);
  }

  return { authorization, items };
}
