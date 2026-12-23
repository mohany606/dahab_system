import api from '@/lib/api';
import type { Order } from '@/lib/types';

const TERMINAL_ITEM_STATUSES = new Set(['cancelled', 'voided', 'void_adjustment', 'refunded']);

export interface PrepaidDiscountRequest {
  type?: string;
  value?: number;
  reason?: string;
  override_pin?: string;
  approver_id?: string;
  authorization?: string;
  free_comp?: boolean;
}

export function prepaidDiscountFingerprint(value: PrepaidDiscountRequest | null | undefined) {
  return JSON.stringify(
    value
      ? {
          type: value.type,
          value: value.value,
          reason: value.reason,
          free_comp: value.free_comp === true,
        }
      : null,
  );
}

export async function applyFreeCompToOrder(
  orderId: number | string,
  options: {
    override_pin?: string;
    approver_id?: string;
    authorization?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<void> {
  const config = options.headers ? { headers: options.headers } : undefined;
  const { data } = await api.get(`/orders/${orderId}`, config);
  const order = (data?.order ?? data) as Order | undefined;
  const items = (order?.items ?? []).filter((item) => !TERMINAL_ITEM_STATUSES.has(item.status));
  if (items.length === 0) {
    throw new Error('Free/Comp requires at least one active order item');
  }

  for (const item of items) {
    await api.patch(
      `/orders/${orderId}/items/${item.id}/discount`,
      {
        discount_type: 'percentage',
        discount_value: 100,
        free_comp: true,
        override_pin: options.override_pin,
        approver_id: options.approver_id,
        authorization: options.authorization,
      },
      config,
    );
  }
}

export async function applyPrepaidDiscount(
  orderId: number | string,
  discount: PrepaidDiscountRequest | null | undefined,
  headers: Record<string, string>,
): Promise<void> {
  if (discount?.free_comp) {
    await applyFreeCompToOrder(orderId, {
      override_pin: discount.override_pin,
      approver_id: discount.approver_id,
      authorization: discount.authorization,
      headers,
    });
    return;
  }

  await api.patch(
    `/orders/${orderId}/discount`,
    {
      discount_type: discount?.type || 'percentage',
      discount_value: discount?.value || 0,
      discount_reason: discount?.reason,
      override_pin: discount?.override_pin,
      approver_id: discount?.approver_id,
      authorization: discount?.authorization,
    },
    { headers },
  );
}
