export interface ParsedDeliveryCharge {
  value: number;
  valid: boolean;
}

/** Parse cashier-entered per-order delivery fee text into a finite non-negative amount. */
export function parseDeliveryChargeInput(
  raw: string | number | null | undefined,
): ParsedDeliveryCharge {
  if (raw === undefined || raw === null) return { value: 0, valid: true };
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0
      ? { value: raw, valid: true }
      : { value: 0, valid: false };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { value: 0, valid: true };
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return { value: 0, valid: false };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return { value: 0, valid: false };
  return { value: parsed, valid: true };
}

/** Payload/fingerprint fragment for delivery_charge; omitted for non-delivery or zero fee. */
export function getDeliveryOrderChargeField(cartState: {
  orderType: string;
  deliveryCharge?: string | number | null;
}): { delivery_charge?: number } {
  if (cartState.orderType !== 'delivery') return {};
  const parsed = parseDeliveryChargeInput(cartState.deliveryCharge);
  if (!parsed.valid || parsed.value <= 0) return {};
  return { delivery_charge: parsed.value };
}
