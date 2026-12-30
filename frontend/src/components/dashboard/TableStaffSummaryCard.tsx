'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowRight, Users } from 'lucide-react';
import { useTranslations } from 'use-intl';
import api from '@/lib/api';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';

export interface TableStaffReportRow {
  table_staff_id: string;
  table_staff_name: string;
  is_active: boolean;
  order_count: number;
  total_amount: number;
  paid_amount: number;
  unpaid_amount: number;
  cancelled_count: number;
}

interface TableStaffReportResponse {
  staff?: TableStaffReportRow[];
  totals?: {
    order_count: number;
    total_amount: number;
    paid_amount: number;
    unpaid_amount: number;
    cancelled_count: number;
  };
}

/** Dashboard summary card linking to the full /dashboard/table-staff drill-down report. */
export function TableStaffSummaryCard({
  startDate,
  endDate,
}: {
  startDate: string;
  endDate: string;
}) {
  const t = useTranslations('dashboard');
  const tCommon = useTranslations('common');
  const formatCurrency = useFormatCurrency();
  const [rows, setRows] = useState<TableStaffReportRow[]>([]);
  const [totalOrders, setTotalOrders] = useState(0);
  const [totalAmount, setTotalAmount] = useState(0);

  useEffect(() => {
    let alive = true;
    api
      .get<TableStaffReportResponse>('/reports/table-staff', {
        params: { start_date: startDate, end_date: endDate },
      })
      .then(({ data }) => {
        if (!alive) return;
        setRows(data.staff ?? []);
        setTotalOrders(data.totals?.order_count ?? 0);
        setTotalAmount(data.totals?.total_amount ?? 0);
      })
      .catch(() => {
        if (!alive) return;
        setRows([]);
        setTotalOrders(0);
        setTotalAmount(0);
      });
    return () => {
      alive = false;
    };
  }, [startDate, endDate]);

  const drillHref = `/dashboard/table-staff?start=${encodeURIComponent(startDate)}&end=${encodeURIComponent(endDate)}`;

  return (
    <section
      className="rounded-xl border border-border bg-card p-4"
      data-testid="dashboard-table-staff-card"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Users size={16} className="text-brand shrink-0" />
          <h2 className="text-sm font-semibold text-foreground">{t('tableStaffReportTitle')}</h2>
        </div>
        <Link
          href={drillHref}
          data-testid="dashboard-table-staff-link"
          className="flex items-center gap-1 text-xs font-medium text-brand hover:text-brand-hover"
        >
          {t('viewAll')} <ArrowRight size={12} className="rtl-flip" />
        </Link>
      </div>

      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('tableStaffEmpty')}</p>
      ) : (
        <>
          <ul className="divide-y divide-border text-sm">
            {rows.slice(0, 5).map((row) => (
              <li
                key={row.table_staff_id}
                className="flex items-center justify-between gap-3 py-1.5"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="truncate font-medium text-foreground">
                    {row.table_staff_name}
                  </span>
                  {!row.is_active && (
                    <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                      {tCommon('inactive')}
                    </span>
                  )}
                </div>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {t('ordersCount', { count: row.order_count })} ·{' '}
                  {formatCurrency(row.total_amount)}
                </span>
              </li>
            ))}
          </ul>
          <div className="mt-2 pt-2 border-t border-border flex items-center justify-between text-xs font-semibold text-foreground">
            <span>
              {t('tableStaffTotalOrders')}: {totalOrders}
            </span>
            <span className="tabular-nums">{formatCurrency(totalAmount)}</span>
          </div>
        </>
      )}
    </section>
  );
}
