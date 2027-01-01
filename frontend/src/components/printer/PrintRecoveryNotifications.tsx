'use client';

import { useEffect, useRef, useState } from 'react';
import { isAxiosError, type AxiosInstance } from 'axios';
import { useTranslations } from 'use-intl';
import api from '@/lib/api';
import { useAuthStore } from '@/store/auth';
import { tenantCan } from '@/lib/permissions';
import { Button } from '@/components/ui/button';

type Job = {
  id: string;
  tenant_id: string;
  order_number: string;
  bill_number?: string;
  printer_name?: string;
  station_name?: string;
  printer_id?: string;
  status: 'failed' | 'uncertain';
  safe_to_retry: boolean;
  detail?: string;
  updated_at: string;
};
type Props = { client?: AxiosInstance; prefix?: string; scopeKey?: string };
export default function PrintRecoveryNotifications(props: Props) {
  const tenant = useAuthStore((s) => s.currentTenant);
  const identity = props.scopeKey ?? String(tenant?.id ?? '');
  if (!props.scopeKey && !tenantCan(tenant, 'printing.execute')) return null;
  return (
    <PrintRecoverySession
      key={identity}
      {...props}
      canReassign={tenantCan(tenant, 'printers.manage')}
    />
  );
}
function PrintRecoverySession({
  client = api,
  prefix = '',
  canReassign,
}: Props & { canReassign: boolean }) {
  const t = useTranslations('printJobs');
  const common = useTranslations('common');
  const [jobs, setJobs] = useState<Job[]>([]);
  const [printers, setPrinters] = useState<{ id: string; name: string }[]>([]);
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [targets, setTargets] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [dismissed, setDismissed] = useState<Record<string, string>>({});
  const busy = useRef(new Set<string>());
  useEffect(() => {
    let cancelled = false;
    const read = () =>
      client
        .get(`${prefix}/print-jobs`)
        .then((r) => {
          if (!cancelled) setJobs(r.data.jobs);
        })
        .catch(() => {});
    void read();
    if (canReassign)
      void client
        .get<{ printers: { id: string; name: string; connection_type: string }[] }>(
          `${prefix}/printers`,
        )
        .then((r) => {
          if (!cancelled)
            setPrinters((r.data.printers ?? []).filter((p) => p.connection_type !== 'webusb'));
        })
        .catch(() => {});
    const timer = setInterval(read, 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [client, prefix, canReassign]);
  const retry = async (job: Job) => {
    if (busy.current.has(job.id)) return;
    busy.current.add(job.id);
    try {
      await client.post(
        `${prefix}/print-jobs/${encodeURIComponent(job.id)}/retry`,
        {
          tenant_id: job.tenant_id,
          confirmCheckedPaper: checked[job.id] === true,
          ...(targets[job.id] ? { printerId: targets[job.id] } : {}),
        },
        { headers: { 'Idempotency-Key': crypto.randomUUID() } },
      );
      setJobs((current) => current.filter((j) => j.id !== job.id));
    } catch (error: unknown) {
      const detail = isAxiosError<{ error?: string }>(error)
        ? error.response?.data.error
        : undefined;
      setErrors((current) => ({
        ...current,
        [job.id]: detail || t('retryFailed'),
      }));
    } finally {
      busy.current.delete(job.id);
    }
  };
  const visible = jobs.filter((j) => dismissed[j.id] !== j.updated_at).slice(0, 3);
  if (!visible.length) return null;
  return (
    <aside
      aria-live="polite"
      className="pointer-events-none fixed bottom-16 start-3 z-40 max-h-[45vh] w-[min(24rem,calc(100vw-1.5rem))] space-y-2 overflow-auto"
    >
      {visible.map((job) => (
        <section
          key={job.id}
          className="space-y-2 rounded-lg border border-border bg-card p-3 text-sm text-card-foreground shadow-lg"
          data-testid="print-job-notification"
        >
          <div className="flex items-center justify-between gap-2">
            <strong>{t('title')}</strong>
            <Button
              className="pointer-events-auto"
              variant="ghost"
              size="sm"
              onClick={() => setDismissed((v) => ({ ...v, [job.id]: job.updated_at }))}
            >
              {common('close')}
            </Button>
          </div>
          <p>
            {job.bill_number || job.order_number} · {job.station_name || job.printer_name} ·{' '}
            {t(job.status)}
          </p>
          <p>{job.detail}</p>
          {job.status === 'uncertain' && (
            <label className="pointer-events-auto flex min-h-11 items-center gap-2">
              <input
                type="checkbox"
                checked={checked[job.id] || false}
                onChange={(e) => setChecked((v) => ({ ...v, [job.id]: e.target.checked }))}
              />
              <span>{t('checkPaper')}</span>
            </label>
          )}
          {canReassign && (
            <select
              aria-label={t('target')}
              value={targets[job.id] || ''}
              onChange={(e) => setTargets((v) => ({ ...v, [job.id]: e.target.value }))}
              className="pointer-events-auto min-h-11 w-full rounded border border-input bg-background px-2"
            >
              <option value="">{job.printer_name || t('target')}</option>
              {printers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
          {!job.printer_id && !canReassign && <p>{t('askManager')}</p>}
          <Button
            className="pointer-events-auto"
            disabled={
              (job.status === 'uncertain' ? !checked[job.id] : !job.safe_to_retry) ||
              (!job.printer_id && !targets[job.id])
            }
            onClick={() => void retry(job)}
          >
            {job.status === 'uncertain' ? t('reprint') : t('retry')}
          </Button>
          {errors[job.id] && <p role="status">{errors[job.id]}</p>}
        </section>
      ))}
    </aside>
  );
}
