/** Domain exclusions shared by kitchen tickets and order lifecycle consumers. */
export const TERMINAL_ITEM_STATUSES: string[] = [
  'cancelled',
  'voided',
  'void_adjustment',
  'refunded',
];

export function isTerminalItemStatus(status: unknown): boolean {
  return typeof status === 'string' && TERMINAL_ITEM_STATUSES.includes(status);
}

export function isKotItemPending(status: unknown): boolean {
  return (
    !isTerminalItemStatus(status) &&
    status !== 'ready' &&
    status !== 'served' &&
    status !== 'completed'
  );
}
