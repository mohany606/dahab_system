'use client';

import { MapPin } from 'lucide-react';
import { Ltr } from '@/components/layout/Ltr';
import type { Order } from '@/lib/types';

interface OrderCustomerSummaryProps {
  order: Pick<Order, 'type' | 'customer' | 'delivery_phone' | 'delivery_address'>;
  walkInLabel: string;
}

export function OrderCustomerSummary({ order, walkInLabel }: OrderCustomerSummaryProps) {
  const isDelivery = order.type === 'delivery';
  const displayPhone =
    (isDelivery ? order.delivery_phone?.trim() : null) || order.customer?.phone?.trim() || null;
  const displayAddress = isDelivery
    ? order.delivery_address?.trim() || order.customer?.address?.trim() || null
    : null;

  if (!order.customer && !displayPhone && !displayAddress) {
    return <span className="text-xs font-medium text-muted-foreground">{walkInLabel}</span>;
  }

  return (
    <>
      {order.customer && (
        <span className="text-xs font-semibold text-blue-900 dark:text-blue-200 truncate">
          {order.customer.name}
        </span>
      )}
      {displayPhone && (
        <span className="text-xs text-blue-600 dark:text-blue-400 shrink-0">
          <Ltr>{displayPhone}</Ltr>
        </span>
      )}
      {displayAddress && (
        <span className="inline-flex items-center gap-1 text-xs text-blue-700 dark:text-blue-300 truncate ms-1">
          <MapPin size={11} className="shrink-0" />
          <span className="truncate">{displayAddress}</span>
        </span>
      )}
    </>
  );
}
