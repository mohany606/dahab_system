/**
 * Print unit tests for Table order type and Table Staff name across:
 * - Backend classic thermal receipt
 * - Backend compact thermal receipt
 * - Backend KOT thermal ticket
 * - Frontend browser web-print HTML (receipt & KOT)
 * - Frontend WebUSB ESC/POS encoders (receipt & KOT)
 * - Shared Z-report sales-by-order-type labels
 *
 * Usage: tsx --tsconfig tests/tsconfig.json -r ./tests/register-tsx.cjs tests/table-staff-printing.test.ts
 */
import assert from 'node:assert/strict';
import {
  buildBillPrintContext,
  buildBillPrintData,
  renderBillDocumentToClassicLines,
} from '../main/printers/document-classic';
import { renderBillDocumentToCompactLines } from '../main/printers/document-compact';
import { renderKotViaDocument } from '../main/printers/document-kot';
import { printLabel } from '../main/print/print-labels.generated';
import type { PrintConceptId } from '../shared/print/concepts';
import {
  buildBillDocument,
  buildZReportDocument,
  isKotDocument,
  isPrintDocument,
} from '../shared/print';

function loadFrontendPrintModules(): {
  webPrint: typeof import('../frontend/src/lib/printer/web-print');
  receiptEncoder: typeof import('../frontend/src/lib/printer/receipt-encoder');
  kotEncoder: typeof import('../frontend/src/lib/printer/kot-encoder');
  kotWebPrint: typeof import('../frontend/src/lib/printer/kot-web-print');
  loadLocaleMessages: (language: any) => Promise<unknown>;
} {
  const path = require('node:path') as typeof import('node:path');
  const moduleApi = require('node:module') as { _resolveFilename: (...args: any[]) => string };
  const originalResolveFilename = moduleApi._resolveFilename;
  moduleApi._resolveFilename = function (
    request: string,
    parent: any,
    isMain: boolean,
    options?: any,
  ) {
    let resolvedRequest = request;
    if (request === '@countries') {
      resolvedRequest = path.resolve(__dirname, '../main/countries.ts');
    } else if (request.startsWith('@/')) {
      resolvedRequest = path.resolve(__dirname, '../frontend/src', request.slice(2));
    } else if (request.startsWith('@print/')) {
      resolvedRequest = path.resolve(__dirname, '../shared/print', request.slice('@print/'.length));
    }
    return originalResolveFilename.call(this, resolvedRequest, parent, isMain, options);
  };
  try {
    return {
      webPrint: require('../frontend/src/lib/printer/web-print'),
      receiptEncoder: require('../frontend/src/lib/printer/receipt-encoder'),
      kotEncoder: require('../frontend/src/lib/printer/kot-encoder'),
      kotWebPrint: require('../frontend/src/lib/printer/kot-web-print'),
      loadLocaleMessages: require('../frontend/src/lib/i18n/loader').loadLocaleMessages,
    };
  } finally {
    moduleApi._resolveFilename = originalResolveFilename;
  }
}

async function main() {
  const { webPrint, receiptEncoder, kotEncoder, kotWebPrint, loadLocaleMessages } =
    loadFrontendPrintModules();
  await loadLocaleMessages('en');
  await loadLocaleMessages('ar');

  const baseBusiness = {
    name: 'Dahab Juice',
    address: '10 Nile Ave',
    phone: '+201001234567',
    country: 'EG',
    currency: 'EGP',
    timezone: 'Africa/Cairo',
    show_name: true,
    show_address: true,
    show_phone: true,
    show_table_number: true,
    show_customer_name: true,
    show_customer_phone: true,
  };

  const baseItems = [
    {
      id: 1,
      order_id: 101,
      product_id: 'p-mango',
      product_name: 'Mango Juice',
      product_sku: null,
      unit_price: 50,
      quantity: 2,
      subtotal: 100,
      tax_amount: 0,
      total: 100,
      addons: [],
      special_instructions: null,
      status: 'pending' as const,
    },
  ];

  const makeOrder = (type: 'table' | 'takeaway' | 'delivery', tableStaffName?: string | null) => ({
    id: 101,
    order_number: 'ORD-501',
    table_id: null,
    customer_id: null,
    type,
    table_staff_id: tableStaffName ? 'ts-1' : null,
    table_staff_name: tableStaffName ?? null,
    status: 'pending' as const,
    subtotal: 100,
    tax_amount: 0,
    discount_amount: 0,
    delivery_charge: 0,
    service_charge: 0,
    total: 100,
    guest_count: null,
    special_instructions: null,
    created_by: 1,
    created_at: '2026-12-30 10:00:00',
    items: baseItems,
    ...(type === 'delivery'
      ? { delivery_address: '12 Nile St', delivery_phone: '+201009998887' }
      : {}),
  });

  const makeBill = (order: ReturnType<typeof makeOrder>) => ({
    id: 501,
    bill_number: 'BILL-501',
    order_id: order.id,
    subtotal: 100,
    tax_amount: 0,
    discount_amount: 0,
    service_charge: 0,
    delivery_charge: 0,
    total: 100,
    paid_amount: 100,
    balance: 0,
    payment_status: 'paid' as const,
    payment_details: [{ method: 'cash', amount: 100, timestamp: '2026-12-30 10:01:00' }],
    order,
  });

  const tenant = {
    id: 1,
    business_name: 'Dahab Juice',
    slug: 'dahab',
    database_name: 'dahab',
    business_type: 'restaurant' as const,
    country: 'EG',
    currency: 'EGP',
    timezone: 'Africa/Cairo',
    plan: 'pro',
    status: 'active',
  };

  // 1. Backend Classic & Compact thermal receipts (English + Arabic + non-table omission)
  const tableOrderEn = makeOrder('table', 'Ahmed');
  const tableBillEn = makeBill(tableOrderEn);
  const ctxEn = buildBillPrintContext({ columns: 48, language: 'en', business: baseBusiness });
  const docEn = buildBillDocument(
    buildBillPrintData(tableOrderEn, tableBillEn, baseBusiness, false),
    ctxEn,
  );
  assert.ok(isPrintDocument(docEn), 'English table-order PrintDocument passes validation');

  const classicEn = renderBillDocumentToClassicLines(docEn, {
    columns: 48,
    language: 'en',
    locale: ctxEn.locale,
    timezone: ctxEn.timezone,
    currency: ctxEn.currency,
    currencySymbol: ctxEn.currencySymbol,
    trimDecimals: false,
    useUnicode: true,
    arabicShaping: false,
    cutMode: 'full',
  }).join('\n');
  assert.ok(
    classicEn.includes('Table Staff: Ahmed'),
    'Classic thermal (EN) includes Table Staff: Ahmed',
  );

  const compactEn = renderBillDocumentToCompactLines(docEn, {
    columns: 48,
    language: 'en',
    locale: ctxEn.locale,
    timezone: ctxEn.timezone,
    currency: ctxEn.currency,
    currencySymbol: ctxEn.currencySymbol,
    trimDecimals: false,
    useUnicode: true,
    arabicShaping: false,
    cutMode: 'full',
  }).join('\n');
  assert.ok(
    compactEn.includes('Table Staff: Ahmed'),
    'Compact thermal (EN) includes Table Staff: Ahmed',
  );

  // Arabic thermal (classic + compact source lines)
  const tableOrderAr = makeOrder('table', 'أحمد');
  const tableBillAr = makeBill(tableOrderAr);
  const ctxAr = buildBillPrintContext({ columns: 48, language: 'ar', business: baseBusiness });
  const docAr = buildBillDocument(
    buildBillPrintData(tableOrderAr, tableBillAr, baseBusiness, false),
    ctxAr,
  );
  assert.ok(isPrintDocument(docAr), 'Arabic table-order PrintDocument passes validation');
  const arClassicGroups: Array<{ sourceLines?: readonly string[] }> = [];
  renderBillDocumentToClassicLines(docAr, {
    columns: 48,
    language: 'ar',
    locale: ctxAr.locale,
    timezone: ctxAr.timezone,
    currency: ctxAr.currency,
    currencySymbol: ctxAr.currencySymbol,
    trimDecimals: false,
    useUnicode: true,
    arabicShaping: true,
    cutMode: 'full',
    rasterGroups: arClassicGroups as any,
  });
  const arClassicSource = arClassicGroups.flatMap((g) => g.sourceLines ?? []).join('\n');
  assert.ok(
    arClassicSource.includes('مسؤول الطاولة: أحمد'),
    'Classic thermal (AR) carries مسؤول الطاولة: أحمد',
  );

  const arCompactGroups: Array<{ sourceLines?: readonly string[] }> = [];
  renderBillDocumentToCompactLines(docAr, {
    columns: 48,
    language: 'ar',
    locale: ctxAr.locale,
    timezone: ctxAr.timezone,
    currency: ctxAr.currency,
    currencySymbol: ctxAr.currencySymbol,
    trimDecimals: false,
    useUnicode: true,
    arabicShaping: true,
    cutMode: 'full',
    rasterGroups: arCompactGroups as any,
  });
  const arCompactSource = arCompactGroups.flatMap((g) => g.sourceLines ?? []).join('\n');
  assert.ok(
    arCompactSource.includes('مسؤول الطاولة: أحمد'),
    'Compact thermal (AR) carries مسؤول الطاولة: أحمد',
  );

  // Non-table takeaway order omits Table Staff line
  const takeawayOrder = makeOrder('takeaway', null);
  const takeawayBill = makeBill(takeawayOrder);
  const takeawayDoc = buildBillDocument(
    buildBillPrintData(takeawayOrder, takeawayBill, baseBusiness, false),
    ctxEn,
  );
  const takeawayClassic = renderBillDocumentToClassicLines(takeawayDoc, {
    columns: 48,
    language: 'en',
    locale: ctxEn.locale,
    timezone: ctxEn.timezone,
    currency: ctxEn.currency,
    currencySymbol: ctxEn.currencySymbol,
    trimDecimals: false,
    useUnicode: true,
    arabicShaping: false,
    cutMode: 'full',
  }).join('\n');
  assert.equal(
    takeawayClassic.includes('Table Staff'),
    false,
    'Classic thermal omits Table Staff line on takeaway orders',
  );

  // 2. Backend KOT (EN + AR + non-table omission)
  const kotEn = renderKotViaDocument(tableOrderEn, baseItems, 'Juice Bar', {
    columns: 42,
    language: 'en',
    useUnicode: true,
    arabicShaping: false,
    cutMode: 'full',
  });
  assert.ok(isKotDocument(kotEn.document), 'EN table-order KotDocument passes validation');
  const kotEnJoined = kotEn.lines.join('\n');
  assert.ok(kotEnJoined.includes('Type: Table'), 'Backend KOT (EN) prints Type: Table');
  assert.ok(
    kotEnJoined.includes('Table Staff: Ahmed'),
    'Backend KOT (EN) prints Table Staff: Ahmed',
  );

  const kotAr = renderKotViaDocument(tableOrderAr, baseItems, 'Juice Bar', {
    columns: 42,
    language: 'ar',
    useUnicode: true,
    arabicShaping: true,
    cutMode: 'full',
  });
  assert.ok(isKotDocument(kotAr.document), 'AR table-order KotDocument passes validation');
  const kotArSource = kotAr.rasterGroups.flatMap((g) => g.sourceLines ?? []).join('\n');
  assert.ok(kotArSource.includes('طاولة'), 'Backend KOT (AR) prints localized order type طاولة');
  assert.ok(
    kotArSource.includes('مسؤول الطاولة: أحمد'),
    'Backend KOT (AR) prints مسؤول الطاولة: أحمد',
  );

  const kotTakeaway = renderKotViaDocument(takeawayOrder, baseItems, 'Juice Bar', {
    columns: 42,
    language: 'en',
    useUnicode: true,
    arabicShaping: false,
    cutMode: 'full',
  });
  assert.equal(
    kotTakeaway.lines.join('\n').includes('Table Staff'),
    false,
    'Backend KOT omits Table Staff line on takeaway orders',
  );

  // 3. Frontend browser web-print HTML (receipt + KOT)
  const htmlEn = webPrint.generateBillHtml(tableBillEn as any, tenant as any, {
    language: 'en',
  });
  assert.ok(
    htmlEn.includes('Table Staff:') && htmlEn.includes('Ahmed'),
    'Web-print receipt HTML (EN) renders Table Staff: Ahmed',
  );

  const htmlAr = webPrint.generateBillHtml(tableBillAr as any, tenant as any, {
    language: 'ar',
  });
  assert.ok(
    htmlAr.includes('مسؤول الطاولة:') && htmlAr.includes('أحمد'),
    'Web-print receipt HTML (AR) renders مسؤول الطاولة: أحمد',
  );

  const htmlTakeaway = webPrint.generateBillHtml(takeawayBill as any, tenant as any, {
    language: 'en',
  });
  assert.equal(
    htmlTakeaway.includes('Table Staff'),
    false,
    'Web-print receipt HTML omits Table Staff line on takeaway orders',
  );

  const kotHtmlEn = kotWebPrint.generateKotHtml(tableOrderEn as any, {
    language: 'en',
    stationName: 'Juice Bar',
  });
  assert.ok(
    kotHtmlEn.includes('Table') && kotHtmlEn.includes('Table Staff') && kotHtmlEn.includes('Ahmed'),
    'Web-print KOT HTML (EN) renders Table type and Table Staff: Ahmed',
  );

  const kotHtmlAr = kotWebPrint.generateKotHtml(tableOrderAr as any, {
    language: 'ar',
    stationName: 'Juice Bar',
  });
  assert.ok(
    kotHtmlAr.includes('طاولة') &&
      kotHtmlAr.includes('مسؤول الطاولة') &&
      kotHtmlAr.includes('أحمد'),
    'Web-print KOT HTML (AR) renders طاولة and مسؤول الطاولة: أحمد',
  );

  const kotHtmlTakeaway = kotWebPrint.generateKotHtml(takeawayOrder as any, {
    language: 'en',
    stationName: 'Juice Bar',
  });
  assert.equal(
    kotHtmlTakeaway.includes('Table Staff'),
    false,
    'Web-print KOT HTML omits Table Staff on takeaway orders',
  );

  // 4. Frontend WebUSB ESC/POS receipt & KOT encoders
  const usbReceiptClassic = Buffer.from(
    receiptEncoder.buildClassicReceiptBytes(tableBillEn as any, tenant as any, {
      language: 'en',
      paperWidth: 80,
    }),
  ).toString('latin1');
  assert.ok(
    usbReceiptClassic.includes('Table Staff: Ahmed'),
    'WebUSB receipt encoder (classic) includes Table Staff: Ahmed',
  );

  const usbReceiptCompact = Buffer.from(
    receiptEncoder.buildCompactReceiptBytes(tableBillEn as any, tenant as any, {
      language: 'en',
      paperWidth: 80,
    }),
  ).toString('latin1');
  assert.ok(
    usbReceiptCompact.includes('Table Staff: Ahmed'),
    'WebUSB receipt encoder (compact) includes Table Staff: Ahmed',
  );

  const usbReceiptDetailed = Buffer.from(
    receiptEncoder.buildDetailedReceiptBytes(tableBillEn as any, tenant as any, {
      language: 'en',
      paperWidth: 80,
    }),
  ).toString('latin1');
  assert.ok(
    usbReceiptDetailed.includes('Table Staff: Ahmed'),
    'WebUSB receipt encoder (detailed) includes Table Staff: Ahmed',
  );

  const usbReceiptTakeaway = Buffer.from(
    receiptEncoder.buildClassicReceiptBytes(takeawayBill as any, tenant as any, {
      language: 'en',
      paperWidth: 80,
    }),
  ).toString('latin1');
  assert.equal(
    usbReceiptTakeaway.includes('Table Staff'),
    false,
    'WebUSB receipt encoder omits Table Staff on takeaway orders',
  );

  const usbKotBytes = Buffer.from(
    kotEncoder.buildKotBytes(tableOrderEn as any, {
      language: 'en',
      stationName: 'Juice Bar',
      paperWidth: 80,
    }),
  ).toString('latin1');
  assert.ok(
    usbKotBytes.includes('Type: Table') && usbKotBytes.includes('Table Staff: Ahmed'),
    'WebUSB KOT encoder includes Type: Table and Table Staff: Ahmed',
  );

  // 5. Z-Report localized order-type label for 'table' (EN + AR)
  const zData = {
    zNumber: 1,
    businessDate: '2026-12-30',
    periodStart: '2026-12-30 00:00:00',
    periodEnd: '2026-12-30 23:59:59',
    openingFloatCents: 0,
    payInCents: 0,
    payOutCents: 0,
    safeDropCents: 0,
    paymentMethods: [{ method: 'cash', count: 2, totalCents: 18000 }],
    refundCount: 0,
    refundedCents: 0,
    taxComponents: [],
    staffSales: [],
    expectedCashCents: 18000,
    countedCashCents: 18000,
    varianceCents: 0,
    closedByName: 'Owner',
    businessName: 'Dahab Juice',
    businessAddress: '',
    taxRegistrationNumber: '',
    isReprint: false,
    extras: {
      discountCents: 0,
      voidCount: 0,
      voidedCents: 0,
      cancellationCount: 0,
      cancelledCents: 0,
      salesByOrderType: [{ type: 'table', count: 2, totalCents: 18000 }],
    },
  };
  const zDocEn = buildZReportDocument(zData, {
    languages: ['en'],
    baseDirection: 'ltr',
    resolveLabel: (conceptId, language) => printLabel(language, conceptId as PrintConceptId),
  });
  assert.equal(
    zDocEn.extras?.orderTypes.rows[0]?.label.primary,
    'Table',
    'Z-report (EN) labels table order type as Table',
  );

  const zDocAr = buildZReportDocument(zData, {
    languages: ['ar'],
    baseDirection: 'rtl',
    resolveLabel: (conceptId, language) => printLabel(language, conceptId as PrintConceptId),
  });
  assert.equal(
    zDocAr.extras?.orderTypes.rows[0]?.label.primary,
    'طاولة',
    'Z-report (AR) labels table order type as طاولة',
  );

  console.log('✅ All table-staff printing checks passed.');
}

main().catch((err) => {
  console.error('❌ table-staff-printing test failed:', err);
  process.exit(1);
});
