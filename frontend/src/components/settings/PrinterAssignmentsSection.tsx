'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import { useTranslations } from 'use-intl';
import { Printer, RefreshCw } from 'lucide-react';
import api from '@/lib/api';
import { useAuthStore } from '@/store/auth';
import { Button } from '@/components/ui/button';
import { SettingsSectionCard, SettingsSectionHeader } from './SettingsSectionCard';
import { PrintingActivity } from './PrintingActivity';

type State = 'configured' | 'available' | 'offline' | 'unavailable' | 'unknown';
type SavedPrinter = { id: string; name: string; connection_type: string };
type Station = { id: string; name: string; printer_id: string | null };
type Issue = {
  code:
    | 'missingCustomer'
    | 'missingStation'
    | 'receiptKitchenOverlap'
    | 'sharedKitchen'
    | 'unassignedCategory';
  severity: 'error' | 'warning';
  name?: string;
};
type Config = {
  tenant_id: string;
  printers: SavedPrinter[];
  stations: Station[];
  customerPrinterId: string;
  issues: Issue[];
  detected: { name: string; compatibility?: string; status?: string }[];
  detectionSucceeded: boolean;
  statuses: { printer_id: string; state: State }[];
};
type Draft = { customer: string; stations: Record<string, string> };
const toDraft = (c: Config): Draft => ({
  customer: c.customerPrinterId ? `id:${c.customerPrinterId}` : '',
  stations: Object.fromEntries(
    c.stations.map((s) => [s.id, s.printer_id ? `id:${s.printer_id}` : '']),
  ),
});
const destination = (value: string) =>
  value.startsWith('id:')
    ? { printerId: value.slice(3) }
    : value.startsWith('queue:')
      ? { windowsQueue: value.slice(6) }
      : null;

export function PrinterAssignmentsSection(props: { isActive: boolean; onSaved: () => void }) {
  const tenantId = useAuthStore((s) => s.currentTenant?.id);
  return <PrinterAssignmentsSession key={String(tenantId ?? '')} {...props} />;
}
function PrinterAssignmentsSession({
  isActive,
  onSaved,
}: {
  isActive: boolean;
  onSaved: () => void;
}) {
  const t = useTranslations('printerSetup');
  const [config, setConfig] = useState<Config | null>(null),
    [draft, setDraft] = useState<Draft | null>(null),
    [error, setError] = useState(''),
    [message, setMessage] = useState(''),
    [saving, setSaving] = useState(false),
    [refreshing, setRefreshing] = useState(false),
    [testing, setTesting] = useState('');
  const hasDraft = useRef(false),
    saveInFlight = useRef(false);
  const load = useCallback(
    async (signal?: AbortSignal) => {
      setRefreshing(true);
      try {
        const r = await api.get<Config>('/printer-assignments', {
          params: { refresh: '1' },
          signal,
        });
        if (!signal?.aborted) {
          setConfig(r.data);
          setError('');
          if (!hasDraft.current) {
            setDraft(toDraft(r.data));
            hasDraft.current = true;
          }
        }
      } catch {
        if (!signal?.aborted) {
          setError(t('loadFailed'));
          setConfig((c) =>
            c
              ? {
                  ...c,
                  statuses: c.statuses.map((s) => ({ ...s, state: 'unknown' })),
                  detectionSucceeded: false,
                }
              : c,
          );
        }
      } finally {
        if (!signal?.aborted) setRefreshing(false);
      }
    },
    [t],
  );
  useEffect(() => {
    if (!isActive) return;
    const c = new AbortController();
    void Promise.resolve().then(() => load(c.signal));
    return () => c.abort();
  }, [isActive, load]);
  async function save() {
    if (!config || !draft || saveInFlight.current) return;
    saveInFlight.current = true;
    setSaving(true);
    setMessage('');
    setError('');
    try {
      const r = await api.put<Config>('/printer-assignments', {
        tenant_id: config.tenant_id,
        customer: destination(draft.customer),
        stations: config.stations.map((s) => ({
          stationId: s.id,
          destination: destination(draft.stations[s.id] ?? ''),
        })),
      });
      setConfig({ ...config, ...r.data });
      setDraft(toDraft(r.data));
      setMessage(t('saved'));
      onSaved();
      await load();
    } catch (e: unknown) {
      if (isAxiosError<{ error?: string; issues?: Issue[] }>(e)) {
        setError(e.response?.data.error || t('saveFailed'));
        if (e.response?.data.issues?.length)
          setConfig((c) => (c ? { ...c, issues: e.response!.data.issues! } : c));
      } else setError(t('saveFailed'));
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  }
  async function test(value: string) {
    if (!value.startsWith('id:')) return;
    setTesting(value);
    setMessage('');
    setError('');
    try {
      await api.post(`/printers/${encodeURIComponent(value.slice(3))}/test`);
      setMessage(t('testSubmitted'));
    } catch {
      setError(t('testFailed'));
    } finally {
      setTesting('');
      void load();
    }
  }
  function row(label: string, value: string, change: (value: string) => void, key: string) {
    const id = value.startsWith('id:') ? value.slice(3) : '';
    const queue = value.startsWith('queue:')
      ? config?.detected.find((q) => q.name === value.slice(6))
      : undefined;
    const status: State = queue
      ? queue.status === 'offline'
        ? 'offline'
        : 'available'
      : (config?.statuses.find((s) => s.printer_id === id)?.state ?? 'configured');
    return (
      <div
        key={key}
        className="grid gap-2 rounded-xl border border-border p-3 sm:grid-cols-[minmax(8rem,1fr)_minmax(12rem,2fr)_auto] sm:items-center"
      >
        <div>
          <label htmlFor={`assignment-${key}`} className="font-medium">
            {label}
          </label>
          {value && (
            <p
              className={`mt-1 text-xs ${status === 'offline' || status === 'unavailable' ? 'text-destructive' : 'text-muted-foreground'}`}
              data-testid={`assignment-status-${key}`}
            >
              {t(`states.${status}`)}
            </p>
          )}
        </div>
        <select
          id={`assignment-${key}`}
          value={value}
          disabled={saving}
          onChange={(e) => change(e.target.value)}
          className="min-h-11 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-sm"
        >
          <option value="">{t('choose')}</option>
          <optgroup label={t('registered')}>
            {config?.printers.map((p) => (
              <option key={p.id} value={`id:${p.id}`}>
                {p.name}
              </option>
            ))}
          </optgroup>
          <optgroup label={t('detected')}>
            {config?.detected
              .filter(
                (q) =>
                  !config.printers.some(
                    (p) =>
                      p.connection_type === 'usb' && p.name.toLowerCase() === q.name.toLowerCase(),
                  ),
              )
              .map((q) => (
                <option
                  key={q.name}
                  value={`queue:${q.name}`}
                  disabled={q.compatibility === 'driver_only'}
                >
                  {q.name}
                </option>
              ))}
          </optgroup>
        </select>
        <Button
          variant="outline"
          className="min-h-11"
          disabled={!id || !!testing || saving}
          onClick={() => void test(value)}
          aria-label={`${t('test')}: ${label}`}
        >
          {t('test')}
        </Button>
      </div>
    );
  }
  return (
    <div className="space-y-5" data-testid="printer-setup">
      <SettingsSectionCard data-testid="printer-assignments">
        <SettingsSectionHeader
          icon={<Printer className="text-brand" size={20} />}
          title={t('title')}
          description={t('description')}
          actions={
            <Button
              variant="outline"
              className="min-h-11"
              disabled={refreshing || saving}
              onClick={() => void load()}
            >
              <RefreshCw size={15} className={refreshing ? 'animate-spin' : ''} />
              {t('refresh')}
            </Button>
          }
        />
        {config && draft && (
          <div className="mt-4 space-y-3">
            {row(
              t('customer'),
              draft.customer,
              (value) => setDraft((d) => (d ? { ...d, customer: value } : d)),
              'customer',
            )}
            {config.stations.map((s) =>
              row(
                t('station', { name: s.name }),
                draft.stations[s.id] ?? '',
                (value) =>
                  setDraft((d) => (d ? { ...d, stations: { ...d.stations, [s.id]: value } } : d)),
                s.id,
              ),
            )}
          </div>
        )}
        <p className="mt-3 text-xs text-muted-foreground">
          {t('availabilityNote')} {t('saveFirst')}
        </p>
        {config?.issues.length ? (
          <div
            className="mt-3 space-y-1 rounded-lg border border-border bg-muted/50 p-3 text-sm"
            data-testid="assignment-issues"
          >
            <strong>{t('checks')}</strong>
            {config.issues.map((i, index) => (
              <p
                key={index}
                className={i.severity === 'error' ? 'text-destructive' : 'text-muted-foreground'}
              >
                {t(`issues.${i.code}`, { name: i.name || t('uncategorized') })}
              </p>
            ))}
            <p>{t('categoryHint')}</p>
          </div>
        ) : null}
        <p className="mt-3 text-xs text-muted-foreground">{t('frozenNote')}</p>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button
            className="min-h-11"
            disabled={!config || saving || refreshing}
            onClick={() => void save()}
          >
            {saving ? t('saving') : t('save')}
          </Button>
          {message && (
            <p role="status" className="text-sm text-brand">
              {message}
            </p>
          )}
          {error && (
            <p role="status" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
      </SettingsSectionCard>
      <PrintingActivity isActive={isActive} printers={config?.printers ?? []} />
    </div>
  );
}
