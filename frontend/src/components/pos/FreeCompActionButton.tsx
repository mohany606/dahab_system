'use client';

import { useEffect, useState } from 'react';
import { Tag } from 'lucide-react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import api from '@/lib/api';

export function FreeCompActionButton({
  selected,
  disabled,
  onClick,
}: {
  selected: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  const t = useTranslations('pos');
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    let active = true;
    api
      .get('/settings/free-comp')
      .then((res) => {
        if (active) setEnabled(res.data?.setting?.value !== 'false');
      })
      .catch((error) => {
        console.error('[POS] Could not load Free/Comp availability:', error);
      });
    return () => {
      active = false;
    };
  }, []);

  if (!enabled && !selected) return null;

  return (
    <Button
      type="button"
      variant={selected ? 'default' : 'outline'}
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
      className="touch-target w-full justify-start gap-2"
    >
      <Tag size={15} />
      <span>{t('methodFreeComp')}</span>
      <span className="ms-auto text-xs tabular-nums">100%</span>
    </Button>
  );
}
