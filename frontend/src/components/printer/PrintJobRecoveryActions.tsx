'use client';
import { useRef, useState } from 'react';
import { isAxiosError, type AxiosInstance } from 'axios';
import { useTranslations } from 'use-intl';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import type { PrintJobSummary, RecoveryPrinter } from '@/lib/printer/print-job';

export function PrintJobRecoveryActions({
  job,
  printers = [],
  canReassign = false,
  onRecovered,
  client = api,
  prefix = '',
}: {
  job: PrintJobSummary;
  printers?: RecoveryPrinter[];
  canReassign?: boolean;
  onRecovered: () => void;
  client?: AxiosInstance;
  prefix?: string;
}) {
  const t = useTranslations('printJobs');
  const [checked, setChecked] = useState(false),
    [target, setTarget] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const inFlight = useRef(false),
    operation = useRef<string | null>(null);
  if (job.status !== 'failed' && job.status !== 'uncertain') return null;
  if (job.review_job_id)
    return <p className="text-xs text-muted-foreground">{t('reviewQueued')}</p>;
  async function retry() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      operation.current ??= crypto.randomUUID();
      await client.post(
        `${prefix}/print-jobs/${encodeURIComponent(job.id)}/retry`,
        {
          tenant_id: job.tenant_id,
          confirmCheckedPaper: checked,
          ...(target ? { printerId: target } : {}),
        },
        { headers: { 'Idempotency-Key': operation.current } },
      );
      onRecovered();
    } catch (e: unknown) {
      setError(
        isAxiosError<{ error?: string }>(e)
          ? e.response?.data.error || t('retryFailed')
          : t('retryFailed'),
      );
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return (
    <div className="space-y-2">
      {job.status === 'uncertain' && (
        <label className="pointer-events-auto flex min-h-11 items-center gap-2">
          <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
          <span>{t('checkPaper')}</span>
        </label>
      )}
      {canReassign && (
        <select
          aria-label={t('target')}
          value={target}
          onChange={(e) => setTarget(e.target.value)}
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
        className="pointer-events-auto min-h-11"
        disabled={
          busy ||
          (job.status === 'uncertain' ? !checked : !job.safe_to_retry) ||
          (!job.printer_id && !target)
        }
        onClick={() => void retry()}
      >
        {job.status === 'uncertain' ? t('reprint') : t('retry')}
      </Button>
      {error && (
        <p role="status" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
