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
