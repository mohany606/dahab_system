'use client';

import { useRef, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import api from '@/lib/api';
import { useLocale, useTranslations } from 'use-intl';

interface OwnerPinAuthorizationModalProps {
  open: boolean;
  operation: string;
  orderId?: string | number;
  title?: string;
  description?: string;
  onClose: () => void;
  onAuthorized: (authorization: string, context?: { todayDate?: string }) => void;
}

function responseError(error: unknown): string | undefined {
  const response = (error as { response?: { data?: { error?: unknown } } })?.response;
  return typeof response?.data?.error === 'string' ? response.data.error : undefined;
}

export function OwnerPinAuthorizationModal(props: OwnerPinAuthorizationModalProps) {
  return props.open ? <OwnerPinAuthorizationDialog {...props} /> : null;
}

function OwnerPinAuthorizationDialog({
  operation,
  orderId,
  title,
  description,
  onClose,
  onAuthorized,
}: OwnerPinAuthorizationModalProps) {
  const arabic = useLocale().startsWith('ar');
  const tCommon = useTranslations('common');
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);
  const completed = useRef(false);

  const handleClose = () => {
    if (inFlight.current) return;
    setPin('');
    setError(null);
    onClose();
  };

  const handleSubmit = async () => {
    if (inFlight.current || completed.current) return;
    if (!/^\d{4,6}$/.test(pin)) {
      setError(
        arabic ? 'أدخل رمز المالك المكون من 4 إلى 6 أرقام.' : 'Enter a 4 to 6 digit Owner PIN.',
      );
      return;
    }

    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    let authorization: unknown;
    let todayDate: unknown;
    try {
      const response = await api.post('/owner-pin/authorize', {
        pin,
        operation,
        ...(orderId !== undefined ? { orderId } : {}),
      });
      authorization = response.data.authorization;
      todayDate = response.data.todayDate;
    } catch (requestError) {
      setPin('');
      const status = (requestError as { response?: { status?: number } })?.response?.status;
      setError(
        arabic
          ? status === 403
            ? 'رمز المالك غير صحيح.'
            : 'تعذر التحقق من رمز المالك. حاول مجددًا.'
          : responseError(requestError) || 'Owner authorization failed. Try again.',
      );
      return;
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
    if (typeof authorization !== 'string' || authorization.length === 0) {
      setPin('');
      setError(
        arabic
          ? 'تعذر التحقق من رمز المالك. حاول مجددًا.'
          : 'Owner authorization failed. Try again.',
      );
      return;
    }
    setPin('');
    completed.current = true;
    onAuthorized(authorization, typeof todayDate === 'string' ? { todayDate } : undefined);
    onClose();
  };

  return (
    <Dialog open onOpenChange={(next) => !next && handleClose()}>
      <DialogContent
        className="sm:max-w-sm"
        data-testid="owner-pin-authorization-modal"
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>{title || (arabic ? 'تفويض المالك' : 'Owner authorization')}</DialogTitle>
          <DialogDescription>
            {description ||
              (arabic
                ? 'أدخل رمز حساب مالك نشط لتفويض هذه العملية. ستبقى مسجلاً للدخول.'
                : 'Enter an active Owner account PIN to authorize this operation. You will remain signed in.')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          <Label htmlFor="owner-authorization-pin">{arabic ? 'رمز المالك' : 'Owner PIN'}</Label>
          <Input
            id="owner-authorization-pin"
            type="password"
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={6}
            autoComplete="off"
            autoFocus
            disabled={submitting}
            value={pin}
            onChange={(event) => setPin(event.target.value.replace(/\D/g, '').slice(0, 6))}
            onKeyDown={(event) => event.key === 'Enter' && handleSubmit()}
            placeholder="••••"
            className="text-center text-lg tracking-[0.5em]"
          />
          {error && (
            <p role="alert" className="text-sm font-medium text-destructive">
              {error}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={handleClose} disabled={submitting}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={handleSubmit} disabled={submitting || pin.length < 4 || pin.length > 6}>
            {submitting ? tCommon('loading') : arabic ? 'تفويض' : 'Authorize'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
