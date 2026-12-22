export interface DeliveryContactCustomer {
  phone?: unknown;
  country_code?: unknown;
  address?: unknown;
}

export interface DeliveryContactOrder {
  type?: unknown;
  delivery_address?: unknown;
  delivery_phone?: unknown;
  customer?: unknown;
}

function asCustomer(value: unknown): DeliveryContactCustomer | null {
  return value && typeof value === 'object' ? (value as DeliveryContactCustomer) : null;
}

export function formatCustomerPhone(customer?: unknown): string {
  const c = asCustomer(customer);
  const phone = String(c?.phone ?? '').trim();
  if (!phone) return '';
  const countryCode = String(c?.country_code ?? '').trim();
  return countryCode && !phone.startsWith(countryCode) ? `${countryCode} ${phone}` : phone;
}

/** Resolve effective delivery contact; order-level values win over the linked customer profile. */
export function resolveOrderDeliveryContact(
  order?: DeliveryContactOrder | null,
  customer?: unknown,
): { address: string; phone: string } {
  const fallback = asCustomer(customer) ?? asCustomer(order?.customer);
  const orderAddress = String(order?.delivery_address ?? '').trim();
  const orderPhone = String(order?.delivery_phone ?? '').trim();
  if (order?.type !== 'delivery') {
    return { address: orderAddress, phone: formatCustomerPhone(fallback) };
  }
  return {
    address: orderAddress || String(fallback?.address ?? '').trim(),
    phone: orderPhone || formatCustomerPhone(fallback),
  };
}

/** Effective receipt customer phone: explicit business field first, else delivery contact fallback. */
export function resolveReceiptCustomerPhone(
  business: { customer_phone?: unknown } | null | undefined,
  order?: DeliveryContactOrder | null,
  bill?: { customer?: unknown } | null,
): string {
  const explicit = String(business?.customer_phone ?? '').trim();
  if (explicit) return explicit;
  return order?.type === 'delivery' ? resolveOrderDeliveryContact(order, bill?.customer).phone : '';
}

/** Hydrate order-level delivery fields from the linked customer without mutating non-delivery orders. */
export function resolvedDeliveryFieldsForOrder(
  order?: DeliveryContactOrder | null,
  customer?: unknown,
): { delivery_address?: string | null; delivery_phone?: string | null } {
  if (order?.type !== 'delivery') return {};
  const fallback = asCustomer(customer) ?? asCustomer(order?.customer);
  const address =
    String(order.delivery_address ?? '').trim() || String(fallback?.address ?? '').trim() || null;
  const phone =
    String(order.delivery_phone ?? '').trim() || String(fallback?.phone ?? '').trim() || null;
  return { delivery_address: address, delivery_phone: phone };
}
