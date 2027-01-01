/** Explicit kitchen destinations; receipt defaults are never kitchen fallbacks. */
export interface KitchenStationSelection {
  stationId?: unknown;
  stationName?: unknown;
}

export class KitchenRoutingError extends Error {
  readonly status = 422;
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`${message} Check Settings > Kitchen Stations and its printer assignment.`);
  }
}

export interface KitchenPrintGroup {
  stationId?: string;
  stationName: string;
  printer: any;
  items: any[];
  routingError?: KitchenRoutingError;
}

export function routeItemsToStations(
  db: any,
  orderItems: any[],
  selection: KitchenStationSelection = {},
): KitchenPrintGroup[] {
  const stations = (
    db.prepare('SELECT * FROM kitchen_stations ORDER BY sort_order, id').all() as any[]
  ).map((station) => {
    let categoryIds: string[] = [];
    let validCategories = true;
    try {
      const parsed = station.category_ids ? JSON.parse(station.category_ids) : [];
      validCategories = Array.isArray(parsed);
      if (validCategories) categoryIds = parsed.filter((id: unknown) => id != null).map(String);
    } catch {
      validCategories = false;
    }
    const printer = station.printer_id
      ? db
          .prepare("SELECT * FROM printers WHERE id = ? AND connection_type IN ('usb', 'network')")
          .get(station.printer_id)
      : null;
    return { ...station, categoryIds, validCategories, printer };
  });
  const selected = selection.stationId !== undefined || selection.stationName !== undefined;
  let requested: (typeof stations)[number] | undefined;
  if (selected) {
    const byId = selection.stationId !== undefined;
    const value = byId ? selection.stationId : selection.stationName;
    if (typeof value !== 'string' || !value.trim()) {
      throw new KitchenRoutingError(
        'KOT_STATION_INVALID',
        'A valid kitchen station ID or name is required.',
      );
    }
    const matches = stations.filter((s) => (byId ? s.id : s.name) === value.trim());
    if (matches.length !== 1) {
      throw new KitchenRoutingError(
        matches.length ? 'KOT_STATION_AMBIGUOUS' : 'KOT_STATION_NOT_FOUND',
        matches.length
          ? 'The kitchen station name is ambiguous; select its ID.'
          : 'The kitchen station does not exist.',
      );
    }
    requested = matches[0];
    if (requested.is_active !== 1 || !requested.validCategories || !requested.printer) {
      throw new KitchenRoutingError(
        'KOT_STATION_UNCONFIGURED',
        'The selected kitchen station is inactive or has no valid host printer/category configuration.',
      );
    }
  }
  const active = stations.filter((s) => s.is_active === 1 && s.validCategories);
  const restricted = active.filter((s) => s.categoryIds.length > 0);
  const catchAll = active.filter((s) => s.categoryIds.length === 0 && s.printer);
  const groups = new Map<string, KitchenPrintGroup>();
  for (const item of orderItems) {
    const product = item.product_id
      ? (db
          .prepare(
            'SELECT p.category_id, c.parent_id FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = ?',
          )
          .get(item.product_id) as any)
      : null;
    const direct = restricted.filter((s) => s.categoryIds.includes(String(product?.category_id)));
    const parent = restricted.filter((s) => s.categoryIds.includes(String(product?.parent_id)));
    const matches = direct.length ? direct : parent.length ? parent : catchAll;
    if (requested && matches.length > 1 && matches.some((s) => s.id === requested.id)) {
      throw new KitchenRoutingError(
        'KOT_STATION_AMBIGUOUS',
        'Kitchen items match more than one station.',
      );
    }
    const station = matches.length === 1 ? matches[0] : undefined;
    if (requested && station?.id !== requested.id) continue;
    const key = station?.id ?? '__unrouted__';
    if (!groups.has(key)) {
      const routingError = !station
        ? new KitchenRoutingError(
            'KOT_ITEMS_UNROUTED',
            'Kitchen items have no unique matching station.',
          )
        : !station.printer
          ? new KitchenRoutingError(
              'KOT_STATION_UNCONFIGURED',
              `Kitchen station "${station.name}" has no valid host printer.`,
            )
          : undefined;
      groups.set(key, {
        stationId: station?.id,
        stationName: station?.name ?? 'Kitchen',
        printer: station?.printer ?? null,
        items: [],
        ...(routingError ? { routingError } : {}),
      });
    }
    groups.get(key)!.items.push(item);
  }
  return [...groups.values()];
}
