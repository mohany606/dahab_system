'use client';
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { RefreshCw } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { SettingsSectionCard, SettingsSectionHeader } from './SettingsSectionCard';
import { PrintJobRecoveryActions } from '@/components/printer/PrintJobRecoveryActions';
import type { PrintJobSummary, RecoveryPrinter } from '@/lib/printer/print-job';

export function PrintingActivity({
  isActive,
  printers,
}: {
  isActive: boolean;
  printers: RecoveryPrinter[];
}) {
  const t = useTranslations('printerSetup');
  const [jobs, setJobs] = useState<PrintJobSummary[]>([]),
    [error, setError] = useState('');
  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const r = await api.get<{ jobs: PrintJobSummary[] }>('/print-jobs', {
          params: { view: 'activity' },
          signal,
        });
        if (!signal?.aborted) {
          setJobs(r.data.jobs);
          setError('');
        }
      } catch {
        if (!signal?.aborted) setError(t('activityFailed'));
      }
    },
    [t],
  );
  useEffect(() => {
    if (!isActive) return;
    const c = new AbortController();
    void Promise.resolve().then(() => load(c.signal));
    const timer = setInterval(() => void load(c.signal), 5000);
    return () => {
      c.abort();
      clearInterval(timer);
    };
  }, [isActive, load]);
  return (
    <SettingsSectionCard data-testid="printing-activity">
      <SettingsSectionHeader
        title={t('activity')}
        description={t('submissionNote')}
        actions={
          <Button variant="outline" className="min-h-11" onClick={() => void load()}>
            <RefreshCw size={15} />
            {t('refreshActivity')}
          </Button>
        }
      />
      {error && (
        <p role="status" className="text-destructive">
          {error}
        </p>
      )}
      <div className="mt-3 max-h-80 space-y-3 overflow-auto">
        {!jobs.length && !error && (
          <p className="text-sm text-muted-foreground">{t('noActivity')}</p>
        )}
        {jobs.map((job) => (
          <article
            key={job.id}
            data-testid="printing-activity-job"
            className="space-y-2 rounded-lg border border-border p-3 text-sm"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong>
                <bdi>{job.bill_number || job.order_number}</bdi>
              </strong>
              <span className="rounded bg-muted px-2 py-1 text-muted-foreground">
                {t(`jobStates.${job.status}`)}
              </span>
            </div>
            <p>
              {t(`documents.${job.document_type}`)} ·{' '}
              <bdi>{job.station_name || job.printer_name || t('unassigned')}</bdi>
              {job.station_name && job.printer_name ? (
                <>
                  {' '}
                  · <bdi>{job.printer_name}</bdi>
                </>
              ) : null}
            </p>
            {job.detail && <p className="text-muted-foreground">{job.detail}</p>}
            <PrintJobRecoveryActions
              job={job}
              printers={printers}
              canReassign
              onRecovered={() => void load()}
            />
          </article>
        ))}
      </div>
    </SettingsSectionCard>
  );
}
