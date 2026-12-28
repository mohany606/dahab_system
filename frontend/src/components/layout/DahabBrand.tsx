'use client';

import Image from 'next/image';
import { useLocale } from 'use-intl';

export default function DahabBrand({ compact = false }: { compact?: boolean }) {
  const isArabic = useLocale().split('-')[0] === 'ar';
  const name = isArabic ? 'دهب' : 'Dahab';
  const size = compact ? 28 : 96;

  return (
    <div
      className={
        compact
          ? 'flo-title-bar__identity pointer-events-none'
          : 'mb-3 flex h-24 items-center justify-center gap-3 text-3xl font-semibold text-(--flo-business-name-color)'
      }
    >
      <div
        className={
          compact ? 'size-7 shrink-0' : 'flex size-20 shrink-0 items-center justify-center'
        }
      >
        <Image
          src="/dahab-emblem.png"
          alt=""
          width={size}
          height={size}
          unoptimized
          className="max-w-none shrink-0"
        />
      </div>
      <span lang={isArabic ? 'ar' : 'en'} dir="auto" className="min-w-0 truncate leading-tight">
        {name}
      </span>
    </div>
  );
}
