'use client';

import { useReducer } from 'react';
import { useTranslations } from 'use-intl';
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
import {
  initialOwnerOrderActionFlow,
  ownerOrderActionFlowReducer,
  type OwnerOrderOperation,
} from '@/lib/owner-order-action-flow';

const operationNames: Record<OwnerOrderOperation, string> = {
  edit: 'order.edit',
  cancel: 'order.cancel',
};

export default function OwnerOrderActions() {
  const tCommon = useTranslations('common');
  const tOrders = useTranslations('orders');
  const tAudit = useTranslations('audit');
  const [flow, dispatch] = useReducer(ownerOrderActionFlowReducer, initialOwnerOrderActionFlow);
  const title =
    flow.step !== 'closed' &&
    (flow.operation === 'edit'
      ? tOrders('editItemTitle', { name: tAudit('entity.order') })
      : tOrders('cancel'));

  const openAction = (operation: OwnerOrderOperation) => dispatch({ type: 'open', operation });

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
        onAuthorized={(authorization) => dispatch({ type: 'authorized', authorization })}
        onClose={() => dispatch({ type: 'pin-closed' })}
      />

      <Dialog
        open={flow.step === 'operation'}
        onOpenChange={(open) => !open && dispatch({ type: 'operation-closed' })}
      >
        {flow.step === 'operation' && (
          <DialogContent data-testid="owner-order-operation-modal">
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription>{tCommon('notAvailable')}</DialogDescription>
            </DialogHeader>
            <div className="space-y-2">
              <Label htmlFor="owner-order-invoice-number">{tOrders('invoiceNumber')}</Label>
              <Input
                id="owner-order-invoice-number"
                data-testid="owner-order-invoice-number"
                value={flow.invoiceNumber}
                onChange={(event) =>
                  dispatch({ type: 'invoice-changed', value: event.target.value })
                }
              />
              <p role="status" className="text-sm text-muted-foreground">
                {tCommon('notAvailable')}
              </p>
            </div>
            <div className="flex justify-end">
              <Button
                type="button"
                variant="outline"
                onClick={() => dispatch({ type: 'operation-closed' })}
              >
                {tCommon('close')}
              </Button>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
