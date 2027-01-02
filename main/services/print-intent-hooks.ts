import { AsyncLocalStorage } from 'node:async_hooks';
import type Database from 'better-sqlite3';
import type { DomainEventActor } from '../../shared/domain-events';

type Event = { type: string; data: Record<string, unknown>; actor: DomainEventActor };
const transactions = new AsyncLocalStorage<{ db: Database.Database; events: Event[] }>();
const types = new Set([
  'order.created',
  'order.items_added',
  'channel_order.accepted',
  'bill.payment_recorded',
  'bill.paid',
]);

function persist(db: Database.Database, events: Event[]): void {
  if (!events.length || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='print_jobs'").get())
    return;
  // Loaded after database initialization; no transport runs in this hook.
  const { persistAutomaticPrintIntent } = require('../printers/job-intents');
  for (const event of events) persistAutomaticPrintIntent(db, event);
}

export function notePrintEvent(db: Database.Database, event: Event): void {
  if (!types.has(event.type)) return;
  const current = transactions.getStore();
  if (current?.db === db) current.events.push(event);
  else persist(db, [event]);
}

export function withPrintIntents<T>(db: Database.Database, fn: () => T): T {
  if (transactions.getStore()?.db === db) return fn();
  return transactions.run({ db, events: [] }, () => {
    const result = fn();
    persist(db, transactions.getStore()!.events);
    return result;
  });
}
