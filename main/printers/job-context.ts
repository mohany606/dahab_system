import { AsyncLocalStorage } from 'node:async_hooks';

export type PrintCapture = {
  printer: any;
  settings: Record<string, string>;
  kitchenMetadata?: Record<string, unknown>;
  bytes?: Buffer;
};
const storage = new AsyncLocalStorage<PrintCapture>();
export const printCapture = () => storage.getStore();
export const withPrintCapture = <T>(context: PrintCapture, fn: () => T): T =>
  storage.run(context, fn);
export function readPrintSetting(
  key: string,
  fallback: (key: string) => string | null,
): string | null {
  const capture = printCapture();
  return capture ? (capture.settings[key] ?? null) : fallback(key);
}
