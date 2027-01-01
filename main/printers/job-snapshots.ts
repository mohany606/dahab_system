import { callOutNameFor, driveThroughTicketFields } from '../services/drive-through';
import { partnerReceiptLines, partnerTicketFields } from '../services/partners/ticket';
import { resolveOrderDeliveryContact } from '../lib/delivery-contact';
import { getCountryByCode, getCurrencySymbol, resolveTenantCurrency } from '../countries';
import {
  shouldShowCustomerNumber,
  resolveReceiptLanguages,
  resolveKotLanguage,
} from '../../shared/print';
import {
  parseStoredLanguagePolicy,
  BILL_LANGUAGE_POLICY_KEY,
  KOT_LANGUAGE_POLICY_KEY,
} from '../lib/print-language-settings';
import { getDatabase, attachEffectiveAddons, parseItemJson } from '../db';
import { printLabel } from '../print/print-labels.generated';
import type { DocumentSnapshot } from './job-store';

export const snapshotSettings = (db: any): Record<string, string> =>
  Object.fromEntries(
    db
      .prepare('SELECT key,value FROM settings')
      .all()
      .map((r: any) => [r.key, r.value]),
  );
export const tenantSettingValue = (db: any, key: string): string | undefined =>
  db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
export const tenantLanguage = (db: any): string => tenantSettingValue(db, 'language') || 'en';
export function resolveTenantReceiptLanguages(db: any) {
  const policy = parseStoredLanguagePolicy(
    BILL_LANGUAGE_POLICY_KEY,
    tenantSettingValue(db, BILL_LANGUAGE_POLICY_KEY),
  ) as any;
  const languages = resolveReceiptLanguages(policy, tenantLanguage(db));
  return { primary: languages[0], additional: languages[1] };
}
export function resolveTenantKotLanguage(db: any): string {
  return resolveKotLanguage(
    parseStoredLanguagePolicy(
      KOT_LANGUAGE_POLICY_KEY,
      tenantSettingValue(db, KOT_LANGUAGE_POLICY_KEY),
    ) as any,
    tenantLanguage(db),
  );
}
export function hasOrderBeenEdited(db: any, orderId: unknown): boolean {
  return !!db
    .prepare(
      "SELECT 1 FROM order_audit_log WHERE order_id=? AND action IN ('order_edited','item_edited') LIMIT 1",
    )
    .get(orderId);
}
export function receiptSnapshot(
  db: ReturnType<typeof getDatabase>,
  order: any,
  bill: any,
  options: { isEdited?: boolean; isReprint?: boolean } = {},
): DocumentSnapshot {
  const orderEdited = options.isEdited === true || hasOrderBeenEdited(db, order.id);
  order.is_edited = orderEdited;
  bill.is_edited = orderEdited;

  // Fetch table info
  if (order.table_id && !order.table) {
    const table: any = db.prepare('SELECT * FROM tables WHERE id = ?').get(order.table_id);
    if (table) {
      order.table = { name: table.number };
    }
  }

  // Fetch business settings for bill template
  const settingsRows = db.prepare('SELECT key, value FROM settings').all() as {
    key: string;
    value: string;
  }[];
  const settings: Record<string, string> = Object.fromEntries(
    settingsRows.map((r) => [r.key, r.value]),
  );

  // Customer + loyalty context, only relevant when the bill or order is tied to a customer
  let customer: any = null;
  let pointsEarned = 0;
  let pointsRedeemed = 0;
  let pointsBalance: number | null = null;
  const effectiveCustomerId = bill.customer_id || order.customer_id;
  if (effectiveCustomerId) {
    customer = db
      .prepare('SELECT name, phone, country_code, address FROM customers WHERE id = ?')
      .get(effectiveCustomerId);
  }
  if (bill.customer_id) {
    const earned = db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) as total FROM loyalty_ledger WHERE bill_id = ? AND type = 'credit'`,
      )
      .get(bill.id) as { total: number };
    pointsEarned = earned.total;

    const redeemed = db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) as total FROM loyalty_ledger WHERE bill_id = ? AND type = 'debit'`,
      )
      .get(bill.id) as { total: number };
    pointsRedeemed = redeemed.total;

    if (['true', '1'].includes(settings.loyalty_enabled || '')) {
      const credits = db
        .prepare(
          `SELECT COALESCE(SUM(amount), 0) as total FROM loyalty_ledger WHERE customer_id = ? AND type = 'credit'`,
        )
        .get(bill.customer_id) as { total: number };
      const debits = db
        .prepare(
          `SELECT COALESCE(SUM(amount), 0) as total FROM loyalty_ledger WHERE customer_id = ? AND type = 'debit'`,
        )
        .get(bill.customer_id) as { total: number };
      pointsBalance = Math.max(0, credits.total - debits.total);
    }
  }

  const resolvedContact = resolveOrderDeliveryContact(order, customer);
  if (order.type === 'delivery') {
    order = {
      ...order,
      delivery_address: resolvedContact.address || null,
      delivery_phone: resolvedContact.phone || null,
    };
  }

  const country = settings.country || '';
  const currency = resolveTenantCurrency(settings.currency, country);
  const business = {
    name: settings.business_name || '',
    address: settings.business_address || '',
    phone: settings.business_phone || '',
    taxRegistrationNumber: settings.tax_registration_number || '',
    currency,
    // CLDR-derived only — a stored currency_symbol setting is not an input
    // (docs/reference/product-invariants.md: no per-store override of a snapshot value).
    currency_symbol: getCurrencySymbol(currency, getCountryByCode(country)?.locale) || currency,
    country,
    instagram_handle: settings.instagram_handle || '',
    customer_name: customer?.name || callOutNameFor(db, bill.order_id),
    customer_phone: resolvedContact.phone,
    // One shared rule, so the receipt and the slip cannot disagree.
    show_customer_phone: shouldShowCustomerNumber({
      showOnReceipts: settings.bill_show_customer_phone !== 'false',
      alwaysForDeliveryOrders: settings.bill_delivery_show_customer_phone_always !== 'false',
      orderType: String(order?.type ?? ''),
    }),
    points_earned: pointsEarned,
    points_redeemed: pointsRedeemed,
    points_balance: pointsBalance,
    trim_decimals: settings.printer_trim_decimals === 'true',
    timezone: settings.timezone || getCountryByCode(country)?.timezone || '',
    show_name: settings.bill_show_name !== 'false',
    show_address: settings.bill_show_address !== 'false',
    show_phone: settings.bill_show_phone !== 'false',
    show_tax_id: settings.bill_show_tax_id === 'true',
    show_tax_breakdown: settings.bill_show_tax_breakdown !== 'false',
    show_customer_name: settings.bill_show_customer_name !== 'false',
    show_table_number: settings.bill_show_table_number !== 'false',
    show_large_order_number: settings.bill_show_large_order_number !== 'false',
    show_logo: settings.bill_show_logo === 'true',
    receipt_logo: settings.receipt_logo || '',
    receipt_logo_raster: settings.receipt_logo_raster || '',
    footer_note: settings.bill_footer_message || '',
  };
  const billTemplate = settings.bill_template;
  // Resolves primary and optional secondary receipt languages from tenant policy.
  const receiptLanguages = resolveTenantReceiptLanguages(db);
  order.partner_lines = partnerReceiptLines(db, order, receiptLanguages.primary);

  return {
    kind: 'receipt',
    order,
    bill,
    business,
    settings,
    template: billTemplate || 'classic',
    language: receiptLanguages.primary,
    additionalLanguage: receiptLanguages.additional,
    isReprint: options.isReprint === true,
  };
}
export function kotSnapshot(
  db: any,
  raw: any,
  items: any[],
  stationName: string,
): DocumentSnapshot {
  const settings = snapshotSettings(db),
    language = resolveTenantKotLanguage(db);
  const order = {
    ...raw,
    show_large_order_number: settings.bill_show_large_order_number !== 'false',
  };
  if (order.table_id) {
    const t = db.prepare('SELECT number FROM tables WHERE id=?').get(order.table_id);
    if (t) order.table = { name: t.number };
  }
  if (order.customer_id) {
    const c = db.prepare('SELECT name FROM customers WHERE id=?').get(order.customer_id);
    if (c) order.customer = { name: c.name };
  }
  const kitchenMetadata = {
    ...driveThroughTicketFields(db, order, printLabel(language, 'pos.dtLane')),
    ...partnerTicketFields(db, order, language),
  };
  return { kind: 'kot', order, items, stationName, settings, language, kitchenMetadata };
}
export function effectiveItems(db: any, orderId: unknown): any[] {
  return attachEffectiveAddons(
    db,
    db.prepare('SELECT * FROM order_items WHERE order_id=?').all(orderId).map(parseItemJson),
  );
}
