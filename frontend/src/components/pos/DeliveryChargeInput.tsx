'use client';

import { Truck } from 'lucide-react';
import { useTranslations } from 'use-intl';
import { parseDeliveryChargeInput } from '@/lib/delivery-charge';

interface DeliveryChargeInputProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  id?: string;
  testId?: string;
}

export function DeliveryChargeInput({
  value,
  onChange,
  disabled = false,
  id = 'pos-cart-delivery-charge-input',
  testId = 'pos-cart-delivery-charge-input',
}: DeliveryChargeInputProps) {
  const tReceipt = useTranslations('receipt');
  const parsed = parseDeliveryChargeInput(value);

  return (
    <div className="flex items-center justify-between gap-2 text-[11px] leading-tight">
      <label
        htmlFor={id}
        className="inline-flex items-center gap-1 text-muted-foreground font-medium shrink-0"
      >
        <Truck size={12} className="shrink-0" />
        <span>{tReceipt('deliveryCharge')}</span>
      </label>
      <input
        id={id}
        data-testid={testId}
        type="number"
        inputMode="decimal"
        min="0"
        step="any"
        disabled={disabled}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="0"
        aria-invalid={!parsed.valid}
        className={`w-24 rounded-md border bg-background px-2 py-1 text-end text-xs font-medium tabular-nums outline-none focus:ring-2 focus:ring-brand ${
          parsed.valid
            ? 'border-border text-foreground'
            : 'border-destructive text-destructive focus:ring-destructive'
        }`}
      />
    </div>
  );
}
