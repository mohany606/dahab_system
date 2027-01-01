'use client';
import { useEffect, useState } from 'react';
import type { AxiosInstance } from 'axios';
import { useTranslations } from 'use-intl';
import api from '@/lib/api';
import { useAuthStore } from '@/store/auth';
import { tenantCan } from '@/lib/permissions';
import { Button } from '@/components/ui/button';
import { PrintJobRecoveryActions } from './PrintJobRecoveryActions';
import type { PrintJobSummary, RecoveryPrinter } from '@/lib/printer/print-job';
type Props = { client?: AxiosInstance; prefix?: string; scopeKey?: string };
export default function PrintRecoveryNotifications(props: Props) {
  const tenant = useAuthStore((s) => s.currentTenant);
  const identity = props.scopeKey ?? String(tenant?.id ?? '');
  if (!props.scopeKey && !tenantCan(tenant, 'printing.execute')) return null;
  return (
    <PrintRecoverySession
      key={identity}
      {...props}
      canReassign={
        ['owner', 'manager'].includes(tenant?.role ?? '') && tenantCan(tenant, 'printers.manage')
      }
    />
  );
}
function PrintRecoverySession({
  client = api,
  prefix = '',
  canReassign,
}: Props & { canReassign: boolean }) {
  const t = useTranslations('printJobs'),
    common = useTranslations('common');
  const [jobs, setJobs] = useState<PrintJobSummary[]>([]),
    [printers, setPrinters] = useState<RecoveryPrinter[]>([]),
    [dismissed, setDismissed] = useState<Record<string, string>>({});
  useEffect(() => {
    let cancelled = false;
    const read = () =>
      client
        .get<{ jobs: PrintJobSummary[] }>(prefix + '/print-jobs')
        .then((r) => {
          if (!cancelled) setJobs(r.data.jobs);
        })
        .catch(() => {});
    void read();
    if (canReassign)
      void client
        .get<{ printers: (RecoveryPrinter & { connection_type: string })[] }>(prefix + '/printers')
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
              className="pointer-events-auto min-h-11"
              variant="ghost"
              size="sm"
              onClick={() => setDismissed((v) => ({ ...v, [job.id]: job.updated_at }))}
            >
              {common('close')}
            </Button>
          </div>
          <p>
            <bdi>{job.bill_number || job.order_number}</bdi> &middot;{' '}
            <bdi>{job.station_name || job.printer_name}</bdi> &middot;{' '}
            {job.status === 'failed' ? t('failed') : t('uncertain')}
          </p>
          <p>{job.detail}</p>
          <PrintJobRecoveryActions
            job={job}
            printers={printers}
            canReassign={canReassign}
            client={client}
            prefix={prefix}
            onRecovered={() => setJobs((current) => current.filter((j) => j.id !== job.id))}
          />
        </section>
      ))}
    </aside>
  );
}
