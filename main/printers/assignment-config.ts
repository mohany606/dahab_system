import type Database from 'better-sqlite3';
import { routeItemsToStations } from './kitchen-routing';
import { businessScope } from './job-store';

export type AssignmentPrinter = {
  id: string;
  name: string;
  connection_type: string;
  ip_address?: string | null;
  port?: number | null;
  is_default: number;
};
export type AssignmentStation = {
  id: string;
  name: string;
  category_ids: string | null;
  printer_id: string | null;
};
export type AssignmentIssue = {
  code: string;
  severity: 'error' | 'warning';
  name?: string;
  station_id?: string;
  printer_id?: string;
};
type QueueIdentity = { name: string; portName?: string; ipAddress?: string; port?: number };
export function physicalPrinterKey(
  p: AssignmentPrinter,
  queues: readonly QueueIdentity[] = [],
): string {
  if (p.connection_type !== 'usb')
    return `tcp:${p.ip_address?.trim().toLowerCase()}:${p.port || 9100}`;
  const q = queues.find((q) => q.name.toLowerCase() === p.name.toLowerCase());
  if (q?.ipAddress) return `tcp:${q.ipAddress.trim().toLowerCase()}:${q.port || 9100}`;
  return q?.portName
    ? `windows-port:${q.portName.toLowerCase()}`
    : `queue:${p.name.trim().toLowerCase()}`;
}

export function assignmentConfig(db: Database.Database, queues: readonly QueueIdentity[] = []) {
  const printers = db
    .prepare("SELECT * FROM printers WHERE connection_type IN ('usb','network') ORDER BY name")
    .all() as AssignmentPrinter[];
  const stations = db
    .prepare(
      'SELECT id,name,category_ids,printer_id FROM kitchen_stations WHERE is_active=1 ORDER BY sort_order,name',
    )
    .all() as AssignmentStation[];
  const customer = printers.find((p) => p.is_default === 1);
  const issues: AssignmentIssue[] = [];
  if (!customer) issues.push({ code: 'missingCustomer', severity: 'error' });
  const destinations = new Map<string, string>();
  for (const station of stations) {
    const printer = printers.find((p) => p.id === station.printer_id);
    if (!printer) {
      issues.push({
        code: 'missingStation',
        severity: 'error',
        name: station.name,
        station_id: station.id,
      });
      continue;
    }
    const key = physicalPrinterKey(printer, queues);
    if (customer && key === physicalPrinterKey(customer, queues))
      issues.push({
        code: 'receiptKitchenOverlap',
        severity: 'error',
        name: station.name,
        station_id: station.id,
        printer_id: printer.id,
      });
    else if (destinations.has(key))
      issues.push({
        code: 'sharedKitchen',
        severity: 'warning',
        name: `${destinations.get(key)} / ${station.name}`,
        station_id: station.id,
      });
    destinations.set(key, station.name);
  }
  const products = db
    .prepare(`SELECT p.id,p.category_id,c.name AS category_name FROM products p
    LEFT JOIN categories c ON c.id=p.category_id WHERE p.is_active=1 AND COALESCE(p.requires_kitchen,1)=1
    AND (c.id IS NULL OR (c.is_active=1 AND c.deleted_at IS NULL))`)
    .all() as { id: string; category_id: string | null; category_name: string | null }[];
  const unrouted = routeItemsToStations(
    db,
    products.map((p) => ({ product_id: p.id })),
  ).filter((g) => !g.stationId);
  const seen = new Set<string>();
  for (const group of unrouted)
    for (const item of group.items) {
      const p = products.find((p) => p.id === item.product_id)!;
      const key = p.category_id ?? '';
      if (!seen.has(key)) {
        issues.push({
          code: 'unassignedCategory',
          severity: 'error',
          name: p.category_name ?? undefined,
        });
        seen.add(key);
      }
    }
  return {
    tenant_id: businessScope(db),
    printers,
    stations,
    customerPrinterId: customer?.id ?? '',
    issues,
  };
}
