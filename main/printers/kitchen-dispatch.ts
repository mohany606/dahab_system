import { enqueueKitchen } from './job-intents';
import { publicJob } from './job-store';
import type { KitchenStationSelection } from './kitchen-routing';

export async function dispatchKitchenTickets(
  db: any,
  order: any,
  items: any[],
  options: KitchenStationSelection & {
    useUnicode?: boolean;
    signal?: AbortSignal;
    arabicShaping?: boolean;
    language: string;
    manualKey?: string;
    actorId?: string;
  },
) {
  const jobs = enqueueKitchen(db, Number(order.id), { ...options, items });
  const failed = jobs.find((j) => j.status === 'failed' || j.status === 'uncertain');
  return {
    ok: !failed,
    anyQueued: jobs.length > 0,
    warnings: [],
    failure: failed
      ? {
          detail: failed.failure_detail,
          code: 'print.kot.failed',
          failureClass: failed.failure_class,
          stage: 'prepare' as const,
          correlationId: undefined,
          connection_type: failed.printer_json
            ? JSON.parse(failed.printer_json).connection_type
            : 'unknown',
        }
      : undefined,
    results: jobs.map(publicJob),
  };
}
