'use client';

import { useRef, type ComponentProps } from 'react';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import AddonModal from '@/components/pos/AddonModal';
import type { SecureEditLine } from '@/lib/secure-order-edit';

type Props = Pick<
  ComponentProps<typeof AddonModal>,
  'product' | 'currency' | 'country' | 'onAdd' | 'onClose'
> & {
  line: SecureEditLine | null;
};

export default function OwnerOrderProductConfiguration({ line, onClose, ...props }: Props) {
  const returnFocus = useRef<HTMLElement | null>(null);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        data-testid="owner-order-product-configuration"
        className="flex flex-col gap-0 border-0 bg-transparent p-0 shadow-none"
        showCloseButton={false}
        aria-describedby={undefined}
        onOpenAutoFocus={() => {
          returnFocus.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(event) => {
          if (returnFocus.current?.isConnected) {
            event.preventDefault();
            returnFocus.current.focus({ preventScroll: true });
          }
        }}
      >
        <DialogTitle className="sr-only">{props.product.name}</DialogTitle>
        <AddonModal
          {...props}
          embedded
          initialQuantity={line?.quantity ?? 1}
          initialVariant={
            line?.variantId
              ? (props.product.variants?.find(
                  (variant) => String(variant.id) === String(line.variantId),
                ) ?? null)
              : null
          }
          initialAddons={
            line
              ? line.addons.map((addon) => ({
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
          initialInstructions={line?.notes ?? ''}
          mode={line ? 'edit' : 'add'}
          onClose={onClose}
        />
      </DialogContent>
    </Dialog>
  );
}
