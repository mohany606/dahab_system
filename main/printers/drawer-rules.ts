import { getDatabase, getSettingValue } from '../db';

/** Determine whether paid bill contains a payment method configured to open cash drawer. */
export function shouldPulseForPayment(
  bill: any,
  database?: ReturnType<typeof getDatabase>,
  settings?: Record<string, string>,
): boolean {
  const configured = settings
    ? settings.cash_drawer_pulse_methods
    : getSettingValue('cash_drawer_pulse_methods');
  let methods: string[] = ['cash', 'card'];
  try {
    const parsed = configured ? JSON.parse(configured) : methods;
    if (Array.isArray(parsed)) {
      const valid = parsed.filter((value): value is string => typeof value === 'string');
      // Non-empty array without valid strings restores defaults; empty array stays empty.
      methods = parsed.length > 0 && valid.length === 0 ? ['cash', 'card'] : valid;
    }
  } catch {
    /* Keep the safe cash/card defaults. */
  }
  if (!bill?.payment_details) return false;
  try {
    const payments =
      typeof bill.payment_details === 'string'
        ? JSON.parse(bill.payment_details)
        : bill.payment_details;
    if (!Array.isArray(payments)) return false;
    const db = database ?? getDatabase();
    return payments.some((payment: any) => {
      if (!payment || Number(payment.amount || 0) <= 0) return false;
      let method = String(payment.method || '').toLowerCase();
      if (method === 'custom' && Number.isSafeInteger(Number(payment.payment_method_id))) {
        const row = db
          .prepare('SELECT name FROM payment_methods WHERE id = ?')
          .get(Number(payment.payment_method_id)) as { name?: string } | undefined;
        method = String(row?.name || method).toLowerCase();
      }
      return methods.some((selected) => selected.toLowerCase() === method);
    });
  } catch {
    return false;
  }
}
