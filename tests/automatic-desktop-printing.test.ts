/** Exercise the real printer store with mocked HTTP and browser/device boundaries. */
import assert from 'node:assert/strict';
import path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const frontendRequire = Module.createRequire(path.join(process.cwd(), 'frontend/package.json'));
const posts: { url: string; body: any }[] = [];
let failure: any = null;
let dialogs = 0;
let browserJobs = 0;
let usbJobs = 0;
const tenant = {
  id: 1,
  business_name: 'Audit Cafe',
  country: 'EG',
  currency: 'EGP',
  timezone: 'Africa/Cairo',
};
const api = {
  get: async () => ({ data: { printers: [] } }),
  post: async (url: string, body: any) => {
    posts.push({ url, body });
    if (failure) throw failure;
    return { data: { success: true, warnings: [] } };
  },
};
class PrintCancelledOnTenantChangeError extends Error {}
Module._load = function (request: string, parent: any, isMain: boolean) {
  if (request === '@/lib/api') return api;
  if (request === '@/store/auth')
    return { useAuthStore: { getState: () => ({ currentTenant: tenant }) } };
  if (request === '@/hooks/useReceiptSettingsSync')
    return {
      ensureReceiptSettingsLoaded: async () => true,
      PrintCancelledOnTenantChangeError,
      isPrintCancelledOnTenantChangeError: (e: unknown) =>
        e instanceof PrintCancelledOnTenantChangeError,
    };
  if (request === 'react-hot-toast')
    return Object.assign(() => {}, { error: () => {}, success: () => {} });
  if (request === 'zustand')
    return originalLoad.call(this, frontendRequire.resolve('zustand'), parent, isMain);
  return originalLoad.apply(this, arguments as any);
};
(globalThis as any).window = {
  electronAPI: {},
  open: () => {
    dialogs++;
    throw new Error('Unexpected print window');
  },
};
(globalThis as any).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
};
(globalThis as any).window.localStorage = (globalThis as any).localStorage;
const { usePrinterStore } = require('../frontend/src/hooks/usePrinter');
const { printerService } = require('../frontend/src/lib/printer/PrinterService');
const { usePosSettingsStore } = require('../frontend/src/store/pos-settings');
const webPrint = require('../frontend/src/lib/printer/web-print');
const { loadLocaleMessages } = require('../frontend/src/lib/i18n');
printerService.printViaBrowser = async () => {
  browserJobs++;
};
printerService.print = async () => {
  usbJobs++;
};
webPrint.printWebBill = async () => {
  browserJobs++;
  return [];
};
const item = {
  id: 1,
  product_id: 'p',
  product_name: 'Tea',
  quantity: 1,
  unit_price: 10,
  subtotal: 10,
  total: 10,
  status: 'pending',
};
const order = {
  id: 10,
  order_number: 'TEST',
  type: 'dine_in',
  release_status: 'released',
  items: [item],
};
const bill = {
  id: 20,
  bill_number: 'B-TEST',
  order,
  subtotal: 10,
  total: 10,
  paid_amount: 10,
  balance: 0,
  payment_status: 'paid',
};
const host = { id: 'receipt', name: 'Application Queue', connection_type: 'usb', is_default: 1 };
let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  posts.length = 0;
  failure = null;
  dialogs = 0;
  browserJobs = 0;
  usbJobs = 0;
  usePrinterStore.setState({ hardwarePrinter: null, printMethod: 'browser', lastError: null });
  await fn();
  passed++;
  console.log(`PASS ${name}`);
}
async function run() {
  await loadLocaleMessages('en');
  usePosSettingsStore.setState({
    kotPrintingEnabled: true,
    language: 'en',
    billTemplateSource: 'core',
    billTemplate: 'classic',
  });
  for (const printMethod of ['browser', 'escpos']) {
    for (const hardwarePrinter of [null, host]) {
      await check(
        `automatic desktop forces host: ${printMethod}, cached printer=${!!hardwarePrinter}`,
        async () => {
          usePrinterStore.setState({ printMethod, hardwarePrinter });
          await usePrinterStore
            .getState()
            .printKot(order, { automatic: true, stationId: 'station-id' });
          await usePrinterStore.getState().printBill(bill, tenant, { automatic: true });
          assert.deepEqual(
            posts.map((p) => p.url),
            ['/printers/print-kot', '/printers/print-bill'],
          );
          assert.equal(posts[0].body.stationId, 'station-id');
          assert.equal(dialogs + browserJobs + usbJobs, 0);
        },
      );
    }
  }
  for (const detail of [
    'No default printer configured. Add a printer in Settings.',
    'Mock queue offline',
  ]) {
    await check(`automatic host failure is non-browser: ${detail}`, async () => {
      failure = {
        response: { status: 502, data: { error: detail, detail, failure_class: 'offline' } },
      };
      await assert.rejects(usePrinterStore.getState().printBill(bill, tenant, { automatic: true }));
      await assert.rejects(usePrinterStore.getState().printKot(order, { automatic: true }));
      assert.equal(posts.length, 2);
      assert.equal(dialogs + browserJobs + usbJobs, 0);
      assert(usePrinterStore.getState().lastError);
    });
  }
  await check('kitchen failure does not prevent the subsequent paid receipt attempt', async () => {
    failure = new Error('Mock kitchen offline');
    await usePrinterStore
      .getState()
      .printKot(order, { automatic: true })
      .catch(() => {});
    failure = null;
    await usePrinterStore.getState().printBill(bill, tenant, { automatic: true });
    assert.deepEqual(
      posts.map((p) => p.url),
      ['/printers/print-kot', '/printers/print-bill'],
    );
    assert.equal(bill.payment_status, 'paid');
    assert.equal(dialogs + browserJobs + usbJobs, 0);
  });
  for (const type of ['delivery', 'table', 'dine_in']) {
    await check(`automatic ${type} and append subset use host without dialogs`, async () => {
      const appended = { ...item, id: 2 };
      await usePrinterStore
        .getState()
        .printKot(
          { ...order, type, items: [item, appended] },
          { automatic: true, items: [appended] },
        );
      assert.deepEqual(
        posts[0].body.items.map((i: any) => i.id),
        [2],
      );
      assert.equal(dialogs + browserJobs + usbJobs, 0);
    });
  }
  await check('terminal/ready-made KOT items do not dispatch', async () => {
    const statuses = [
      'cancelled',
      'voided',
      'void_adjustment',
      'refunded',
      'ready',
      'served',
      'completed',
    ];
    await usePrinterStore.getState().printKot(
      {
        ...order,
        items: [
          ...statuses.map((status) => ({ ...item, status })),
          { ...item, requires_kitchen: 0 },
        ],
      },
      { automatic: true },
    );
    assert.equal(posts.length + dialogs + browserJobs + usbJobs, 0);
  });
  await check('manual browser receipt remains functional', async () => {
    await usePrinterStore.getState().printBill(bill, tenant);
    assert.equal(browserJobs, 1);
    assert.equal(posts.length, 0);
  });
  await check('manual browser KOT remains functional', async () => {
    await usePrinterStore.getState().printKot(order);
    assert.equal(browserJobs, 1);
    assert.equal(posts.length, 0);
  });
  await check('automatic non-desktop browser retains its existing browser workflow', async () => {
    delete (globalThis as any).window.electronAPI;
    await usePrinterStore.getState().printKot(order, { automatic: true });
    assert.equal(browserJobs, 1);
    assert.equal(posts.length, 0);
  });
  await check(
    'browser ESC/POS preferences cannot create duplicate host intents for WebUSB',
    async () => {
      delete (globalThis as any).window.electronAPI;
      const original = (globalThis as any).localStorage.getItem;
      (globalThis as any).localStorage.getItem = () =>
        JSON.stringify({ state: { printMethod: 'escpos' } });
      try {
        assert.equal(
          require('../frontend/src/lib/printer/intent-headers').printIntentHeaders()[
            'x-print-host'
          ],
          'false',
        );
      } finally {
        (globalThis as any).localStorage.getItem = original;
      }
    },
  );
  await check('desktop intent persists independently of browser print preferences', async () => {
    (globalThis as any).window.electronAPI = {};
    assert.equal(
      require('../frontend/src/lib/printer/intent-headers').printIntentHeaders()['x-print-host'],
      'true',
    );
  });
  console.log(`Automatic desktop printing: ${passed}/${passed} cases passed, 0 failed`);
}
run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    Module._load = originalLoad;
  });
