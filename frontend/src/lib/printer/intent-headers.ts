import { usePosSettingsStore } from '@/store/pos-settings';

/** Carry terminal-local preferences to the transaction that owns the business write. */
export function printIntentHeaders(): Record<string, string> {
  if (typeof window === 'undefined') return {};
  const settings = usePosSettingsStore.getState();
  // Browser ESC/POS may mean local WebUSB, not a host job.
  const host = !!window.electronAPI;
  return { 'x-print-host': String(host), 'x-print-receipt': String(settings.autoPrintBill) };
}
