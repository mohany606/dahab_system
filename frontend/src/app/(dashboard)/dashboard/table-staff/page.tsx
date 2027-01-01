'use client';

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { ArrowLeft, Printer, Receipt, Users } from 'lucide-react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import api from '@/lib/api';
import { useAuthStore } from '@/store/auth';
import { usePrinterStore } from '@/hooks/usePrinter';
import { usePosSettingsStore } from '@/store/pos-settings';
import { tenantCan } from '@/lib/permissions';
import { isIsoDate } from '@/lib/iso-date';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { useFormatDate } from '@/hooks/useFormatDate';
import { Ltr } from '@/components/layout/Ltr';
import { Button } from '@/components/ui/button';
import type { Bill, Order } from '@/lib/types';
import type { TableStaffReportRow } from '@/components/dashboard/TableStaffSummaryCard';

type DatePreset = 'today' | 'yesterday' | 'last7' | 'custom';

interface TableStaffReportTotals {
  order_count: number;
  total_amount: number;
  paid_amount: number;
  unpaid_amount: number;
  cancelled_count: number;
}

interface TableStaffReportPayload {
  startDate: string;
  endDate: string;
  staff: TableStaffReportRow[];
  totals: TableStaffReportTotals;
}

interface TableStaffOrdersPayload {
  startDate: string;
  endDate: string;
  staffMember: {
    id: string;
    name: string;
    is_active: boolean;
  } | null;
  orders: Order[];
}

function localDateIso(offsetDays = 0, timeZone?: string): string {
  const target = new Date(Date.now() + offsetDays * 86_400_000);
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || undefined }).format(target);
  } catch {
    return target.toISOString().slice(0, 10);
  }
}

function TableStaffReportView() {
  const t = useTranslations('dashboard');
  const tCommon = useTranslations('common');
  const tOrders = useTranslations('orders');
  const tPos = useTranslations('pos');
  const tRetry = useTranslations('errorRecovery.actions');
  const params = useSearchParams();
  const currentTenant = useAuthStore((s) => s.currentTenant);
  const { printBill } = usePrinterStore();
  const { printerUseUnicode, printerArabicShaping } = usePosSettingsStore();
  const canViewReports = tenantCan(currentTenant, 'reports.view');
  const canPrintBills = tenantCan(currentTenant, 'bills.print');
  const fmt = useFormatCurrency();
  const { formatDateTime } = useFormatDate();

  const tz = currentTenant?.timezone;
  const todayIso = localDateIso(0, tz);
  const yesterdayIso = localDateIso(-1, tz);
  const last7StartIso = localDateIso(-6, tz);

  const startParam = params.get('start');
  const endParam = params.get('end');
  const hasValidParamRange = isIsoDate(startParam) && isIsoDate(endParam);

  const [startDate, setStartDate] = useState<string>(() =>
    hasValidParamRange ? startParam! : todayIso,
  );
  const [endDate, setEndDate] = useState<string>(() => (hasValidParamRange ? endParam! : todayIso));
  const [preset, setPreset] = useState<DatePreset>(() => {
    if (!hasValidParamRange) return 'today';
    if (startParam === todayIso && endParam === todayIso) return 'today';
    if (startParam === yesterdayIso && endParam === yesterdayIso) return 'yesterday';
    if (startParam === last7StartIso && endParam === todayIso) return 'last7';
    return 'custom';
  });

  const [report, setReport] = useState<TableStaffReportPayload | null>(null);
  const [reportFailed, setReportFailed] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);

  const [selectedStaffId, setSelectedStaffId] = useState<string | null>(null);
  const [selectedStaffOrders, setSelectedStaffOrders] = useState<TableStaffOrdersPayload | null>(
    null,
  );
  const [ordersFailed, setOrdersFailed] = useState(false);
  const [selectedOrderId, setSelectedOrderId] = useState<number | null>(null);
  const [reprintingBillId, setReprintingBillId] = useState<number | null>(null);

  const reportSeq = useRef(0);
  const ordersSeq = useRef(0);

  useEffect(() => {
    if (!canViewReports) return;
    const controller = new AbortController();
    const seq = ++reportSeq.current;
    api
      .get<TableStaffReportPayload>('/reports/table-staff', {
        params: { start_date: startDate, end_date: endDate },
        signal: controller.signal,
      })
      .then(({ data }) => {
        if (seq !== reportSeq.current) return;
        setReportFailed(false);
        setReport(data);
        setSelectedStaffId((prev) => {
          if (prev && data.staff.some((s) => s.table_staff_id === prev)) return prev;
          return data.staff[0]?.table_staff_id ?? null;
        });
      })
      .catch(() => {
        if (seq !== reportSeq.current || controller.signal.aborted) return;
        setReport(null);
        setReportFailed(true);
      });
    return () => controller.abort();
  }, [canViewReports, startDate, endDate, reloadToken]);

  useEffect(() => {
    if (!canViewReports || !selectedStaffId) return;
    const controller = new AbortController();
    const seq = ++ordersSeq.current;
    api
      .get<TableStaffOrdersPayload>(
        `/reports/table-staff/${encodeURIComponent(selectedStaffId)}/orders`,
        {
          params: { start_date: startDate, end_date: endDate },
          signal: controller.signal,
        },
      )
      .then(({ data }) => {
        if (seq !== ordersSeq.current) return;
        setOrdersFailed(false);
        setSelectedStaffOrders(data);
        setSelectedOrderId((prev) => {
          if (prev && data.orders.some((o) => o.id === prev)) return prev;
          return data.orders[0]?.id ?? null;
        });
      })
      .catch(() => {
        if (seq !== ordersSeq.current || controller.signal.aborted) return;
        setSelectedStaffOrders(null);
        setOrdersFailed(true);
      });
    return () => controller.abort();
  }, [canViewReports, selectedStaffId, startDate, endDate, reloadToken]);

  const applyPreset = (nextPreset: DatePreset) => {
    setPreset(nextPreset);
    if (nextPreset === 'today') {
      setStartDate(todayIso);
      setEndDate(todayIso);
    } else if (nextPreset === 'yesterday') {
      setStartDate(yesterdayIso);
      setEndDate(yesterdayIso);
    } else if (nextPreset === 'last7') {
      setStartDate(last7StartIso);
      setEndDate(todayIso);
    }
  };

  const handleSelectStaff = (staffId: string) => {
    setSelectedStaffId(staffId);
    setSelectedStaffOrders(null);
    setSelectedOrderId(null);
    setOrdersFailed(false);
  };

  const handleReprint = useCallback(
    async (order: Order, bill: Bill) => {
      if (!canPrintBills) return;
      setReprintingBillId(bill.id);
      try {
        const billForPrint: Bill = { ...bill, order };
        await printBill(
          billForPrint,
          {
            business_name: currentTenant?.business_name || tCommon('businessNameFallback'),
            currency: currentTenant?.currency || '',
            country: currentTenant?.country || '',
            timezone: currentTenant?.timezone || '',
            currency_display: currentTenant?.currency_display,
            number_digits: currentTenant?.number_digits,
          },
          {
            isReprint: true,
            useUnicode: printerUseUnicode,
            arabicShaping: printerArabicShaping,
          },
        );
      } catch {
        toast.error(t('tableStaffReprintFailed'));
      } finally {
        setReprintingBillId(null);
      }
    },
    [canPrintBills, printBill, currentTenant, tCommon, printerUseUnicode, printerArabicShaping, t],
  );

  if (!canViewReports) return null;

  const staffRows = report?.staff ?? [];
  const totals = report?.totals ?? {
    order_count: 0,
    total_amount: 0,
    paid_amount: 0,
    unpaid_amount: 0,
    cancelled_count: 0,
  };
  const showCancelledColumn = totals.cancelled_count > 0;
  const activeOrdersList = selectedStaffId && selectedStaffOrders ? selectedStaffOrders.orders : [];
  const selectedOrder = activeOrdersList.find((o) => o.id === selectedOrderId) ?? null;
  const selectedStaffSummary = staffRows.find((s) => s.table_staff_id === selectedStaffId) ?? null;

  const backHref = `/dashboard?start=${encodeURIComponent(startDate)}&end=${encodeURIComponent(endDate)}`;

  return (
    <div className="mx-auto max-w-6xl p-4 md:p-6 space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Link
            href={backHref}
            aria-label={tCommon('back')}
            className="touch-target flex items-center justify-center rounded-lg text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft size={18} className="rtl-flip" />
          </Link>
          <div>
            <h1 className="text-xl font-bold text-foreground flex items-center gap-2">
              <Users size={20} className="text-brand" />
              {t('tableStaffReportTitle')}
            </h1>
            <p className="text-xs text-muted-foreground">{t('tableStaffReportSubtitle')}</p>
          </div>
        </div>

        {/* Date range presets & custom pickers */}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant={preset === 'today' ? 'default' : 'outline'}
            onClick={() => applyPreset('today')}
          >
            {t('tableStaffToday')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={preset === 'yesterday' ? 'default' : 'outline'}
            onClick={() => applyPreset('yesterday')}
          >
            {t('tableStaffYesterday')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={preset === 'last7' ? 'default' : 'outline'}
            onClick={() => applyPreset('last7')}
          >
            {t('tableStaffLast7Days')}
          </Button>
          <div className="flex items-center gap-1.5">
            <input
              type="date"
              aria-label={t('periodStart')}
              value={startDate}
              max={endDate}
              onChange={(e) => {
                if (e.target.value) {
                  setPreset('custom');
                  setStartDate(e.target.value);
                  if (e.target.value > endDate) setEndDate(e.target.value);
                }
              }}
              className="h-9 rounded-lg border border-border bg-card px-2.5 text-xs text-foreground"
              dir="ltr"
            />
            <span className="text-xs text-muted-foreground">–</span>
            <input
              type="date"
              aria-label={t('periodEnd')}
              value={endDate}
              min={startDate}
              onChange={(e) => {
                if (e.target.value) {
                  setPreset('custom');
                  setEndDate(e.target.value);
                  if (e.target.value < startDate) setStartDate(e.target.value);
                }
              }}
              className="h-9 rounded-lg border border-border bg-card px-2.5 text-xs text-foreground"
              dir="ltr"
            />
          </div>
        </div>
      </div>

      {/* KPI Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="rounded-xl border border-border bg-card p-4">
          <p className="text-xs font-medium text-muted-foreground">{t('tableStaffTotalOrders')}</p>
          <p className="mt-1 text-2xl font-bold tabular-nums text-foreground">
            {totals.order_count}
          </p>
        </div>
        <div className="rounded-xl border border-border bg-card p-4">
          <p className="text-xs font-medium text-muted-foreground">{t('tableStaffTotalSales')}</p>
          <p className="mt-1 text-2xl font-bold tabular-nums text-foreground">
            {fmt(totals.total_amount)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
            {t('tableStaffPaidAmount')}: {fmt(totals.paid_amount)}
            {totals.unpaid_amount > 0
              ? ` · ${t('tableStaffUnpaidAmount')}: ${fmt(totals.unpaid_amount)}`
              : ''}
          </p>
        </div>
        <div className="rounded-xl border border-border bg-card p-4">
          <p className="text-xs font-medium text-muted-foreground">{t('tableStaffActiveCount')}</p>
          <p className="mt-1 text-2xl font-bold tabular-nums text-foreground">{staffRows.length}</p>
        </div>
      </div>

      {reportFailed && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900 dark:border-red-500/40 dark:bg-red-950/30 dark:text-red-200"
        >
          <span>{t('tableStaffLoadFailed')}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setReloadToken((n) => n + 1)}
          >
            {tRetry('retry')}
          </Button>
        </div>
      )}

      {/* Per-Staff Summary Table */}
      <div
        className="overflow-hidden rounded-2xl border border-border bg-card"
        data-testid="table-staff-report-table"
      >
        {report === null && !reportFailed ? (
          <p className="p-8 text-center text-sm text-muted-foreground">{tCommon('loading')}</p>
        ) : staffRows.length === 0 ? (
          <div className="flex min-h-40 flex-col items-center justify-center px-6 py-10 text-center">
            <Users size={24} className="mb-2 text-muted-foreground" />
            <p className="text-sm font-medium text-foreground">{t('tableStaffEmpty')}</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-xs text-muted-foreground border-b border-border">
                <tr>
                  <th className="px-4 py-3 text-start font-medium">{t('tableStaffNameColumn')}</th>
                  <th className="px-4 py-3 text-end font-medium">{t('tableStaffOrdersColumn')}</th>
                  <th className="px-4 py-3 text-end font-medium">{t('tableStaffTotalColumn')}</th>
                  {showCancelledColumn && (
                    <th className="px-4 py-3 text-end font-medium">
                      {t('tableStaffCancelledColumn')}
                    </th>
                  )}
                  <th className="px-4 py-3 text-end font-medium" />
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {staffRows.map((row) => {
                  const isSelected = selectedStaffId === row.table_staff_id;
                  return (
                    <tr
                      key={row.table_staff_id}
                      onClick={() => handleSelectStaff(row.table_staff_id)}
                      className={`cursor-pointer transition-colors ${
                        isSelected ? 'bg-brand/5' : 'hover:bg-muted/40'
                      }`}
                    >
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-foreground">
                            {row.table_staff_name}
                          </span>
                          {!row.is_active && (
                            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                              {tCommon('inactive')}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-end font-semibold tabular-nums">
                        {row.order_count}
                      </td>
                      <td className="px-4 py-3 text-end font-semibold tabular-nums">
                        {fmt(row.total_amount)}
                      </td>
                      {showCancelledColumn && (
                        <td className="px-4 py-3 text-end tabular-nums text-muted-foreground">
                          {row.cancelled_count}
                        </td>
                      )}
                      <td className="px-4 py-3 text-end">
                        <Button
                          type="button"
                          size="sm"
                          variant={isSelected ? 'default' : 'outline'}
                          data-testid={`view-staff-orders-${row.table_staff_id}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleSelectStaff(row.table_staff_id);
                          }}
                        >
                          {t('tableStaffViewOrders')}
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Individual Orders Master/Detail Drill-Down */}
      {staffRows.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Staff Orders List */}
          <div
            className="lg:col-span-5 rounded-2xl border border-border bg-card overflow-hidden"
            data-testid="table-staff-orders-list"
          >
            <div className="px-4 py-3 border-b border-border bg-muted/40">
              <h2 className="text-sm font-semibold text-foreground">
                {selectedStaffSummary
                  ? t('tableStaffOrdersFor', { name: selectedStaffSummary.table_staff_name })
                  : t('tableStaffSelectPrompt')}
              </h2>
            </div>

            {!selectedStaffId ? (
              <p className="p-6 text-center text-sm text-muted-foreground">
                {t('tableStaffSelectPrompt')}
              </p>
            ) : ordersFailed ? (
              <p className="p-6 text-center text-sm text-destructive">
                {t('tableStaffOrdersLoadFailed')}
              </p>
            ) : selectedStaffOrders === null ? (
              <p className="p-6 text-center text-sm text-muted-foreground">{tCommon('loading')}</p>
            ) : activeOrdersList.length === 0 ? (
              <p className="p-6 text-center text-sm text-muted-foreground">
                {t('tableStaffEmpty')}
              </p>
            ) : (
              <ul className="divide-y divide-border max-h-[520px] overflow-y-auto">
                {activeOrdersList.map((order) => {
                  const isOrderSelected = selectedOrder?.id === order.id;
                  const bill = order.bill ?? order.bills?.[0] ?? null;
                  return (
                    <li key={order.id}>
                      <button
                        type="button"
                        data-testid={`table-staff-order-row-${order.id}`}
                        onClick={() => setSelectedOrderId(order.id)}
                        className={`w-full text-start px-4 py-3 transition-colors flex flex-col gap-1 ${
                          isOrderSelected ? 'bg-brand/10' : 'hover:bg-muted/50'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-sm text-foreground">
                            #<Ltr>{order.order_number}</Ltr>
                          </span>
                          <span className="font-bold text-sm tabular-nums text-foreground">
                            {fmt(Number(bill?.total ?? order.total))}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                          <span className="truncate">{formatDateTime(order.created_at)}</span>
                          <span
                            className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                              order.status === 'cancelled'
                                ? 'bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-300'
                                : bill?.payment_status === 'paid'
                                  ? 'bg-green-100 text-green-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                                  : 'bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300'
                            }`}
                          >
                            {order.status === 'cancelled'
                              ? tOrders('cancelled')
                              : bill?.payment_status === 'paid'
                                ? tOrders('paid')
                                : order.status}
                          </span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Independent Individual Order Detail */}
          <div
            className="lg:col-span-7 rounded-2xl border border-border bg-card overflow-hidden"
            data-testid="table-staff-order-detail"
          >
            {!selectedOrder ? (
              <div className="flex min-h-64 flex-col items-center justify-center p-8 text-center text-muted-foreground">
                <Receipt size={24} className="mb-2" />
                <p className="text-sm">{t('tableStaffSelectOrderPrompt')}</p>
              </div>
            ) : (
              (() => {
                const bill = selectedOrder.bill ?? selectedOrder.bills?.[0] ?? null;
                const items = selectedOrder.items ?? [];
                const paymentDetails = Array.isArray(bill?.payment_details)
                  ? bill.payment_details
                  : [];
                return (
                  <div className="p-5 space-y-4">
                    <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-border">
                      <div>
                        <h3 className="text-lg font-bold text-foreground">
                          #<Ltr>{selectedOrder.order_number}</Ltr>
                        </h3>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          {formatDateTime(selectedOrder.created_at)}
                          {bill?.bill_number ? ` · ${bill.bill_number}` : ''}
                        </p>
                        {selectedOrder.table_staff_name && (
                          <p className="text-xs font-medium text-emerald-700 dark:text-emerald-300 mt-1">
                            {tPos('tableStaff')}: {selectedOrder.table_staff_name}
                          </p>
                        )}
                      </div>
                      {canPrintBills && bill && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={reprintingBillId === bill.id}
                          onClick={() => void handleReprint(selectedOrder, bill)}
                        >
                          <Printer size={14} className="me-1.5" />
                          {tCommon('reprint')}
                        </Button>
                      )}
                    </div>

                    {/* Line Items & Add-ons */}
                    <div className="divide-y divide-border">
                      {items.map((item) => (
                        <div key={item.id} className="py-2 flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-foreground">
                              <span className="tabular-nums me-1.5">{item.quantity}×</span>
                              {item.product_name}
                            </p>
                            {Array.isArray(item.addons) && item.addons.length > 0 && (
                              <p className="text-xs text-muted-foreground mt-0.5">
                                {item.addons
                                  .map((a) =>
                                    (a.quantity ?? 1) > 1
                                      ? `+ ${a.name} ×${a.quantity}`
                                      : `+ ${a.name}`,
                                  )
                                  .join(', ')}
                              </p>
                            )}
                            {item.special_instructions && (
                              <p className="text-xs italic text-muted-foreground mt-0.5">
                                {item.special_instructions}
                              </p>
                            )}
                          </div>
                          <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                            {fmt(Number(item.total))}
                          </span>
                        </div>
                      ))}
                    </div>

                    {/* Totals */}
                    <div className="pt-3 border-t border-border space-y-1 text-sm">
                      <div className="flex justify-between text-muted-foreground">
                        <span>{tCommon('subtotal')}</span>
                        <span className="tabular-nums">
                          {fmt(Number(bill?.subtotal ?? selectedOrder.subtotal))}
                        </span>
                      </div>
                      {Number(bill?.discount_amount ?? selectedOrder.discount_amount) > 0 && (
                        <div className="flex justify-between text-muted-foreground">
                          <span>{tCommon('discount')}</span>
                          <span className="tabular-nums">
                            -{fmt(Number(bill?.discount_amount ?? selectedOrder.discount_amount))}
                          </span>
                        </div>
                      )}
                      {Number(bill?.tax_amount ?? selectedOrder.tax_amount) > 0 && (
                        <div className="flex justify-between text-muted-foreground">
                          <span>{tCommon('tax')}</span>
                          <span className="tabular-nums">
                            {fmt(Number(bill?.tax_amount ?? selectedOrder.tax_amount))}
                          </span>
                        </div>
                      )}
                      <div className="flex justify-between font-bold text-foreground pt-1 border-t border-border">
                        <span>{tCommon('total')}</span>
                        <span className="tabular-nums">
                          {fmt(Number(bill?.total ?? selectedOrder.total))}
                        </span>
                      </div>
                    </div>

                    {/* Payment Methods */}
                    {paymentDetails.length > 0 && (
                      <div className="pt-2 border-t border-border space-y-1">
                        <p className="text-xs font-semibold text-muted-foreground">
                          {t('paymentMethods')}
                        </p>
                        <div className="flex flex-wrap gap-2">
                          {paymentDetails.map((p, idx) => (
                            <span
                              key={`${p.method}-${idx}`}
                              className="inline-flex items-center gap-1.5 rounded-md bg-muted px-2.5 py-1 text-xs font-medium text-foreground capitalize"
                            >
                              <span>{p.method}</span>
                              <span className="tabular-nums font-semibold">
                                {fmt(Number(p.amount))}
                              </span>
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default function TableStaffReportPage() {
  return (
    <Suspense fallback={null}>
      <TableStaffReportView />
    </Suspense>
  );
}
