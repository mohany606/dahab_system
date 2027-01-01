import { test, expect, type Page } from './helpers/printing-test';
import { E2E_BASE_URL as BASE } from './helpers/urls';
import { loginWithPassword, setLanguage, getE2eToken, E2E_PASSWORD } from './helpers/test-auth';
import fs from 'node:fs';
import path from 'node:path';

const screenshotDir = path.resolve(__dirname, '../../data/phase4/screenshots');
test.afterEach(async ({ request }) => {
  const response = await request.put(BASE + '/api/settings/language', {
    maxRetries: 2,
    headers: { Authorization: 'Bearer ' + getE2eToken() },
    data: { value: 'en' },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
});
function fixture() {
  return {
    tenant_id: 'test-store',
    printers: [
      { id: 'customer', name: 'طابعة العملاء', connection_type: 'usb', is_default: 1 },
      { id: 'drinks', name: 'طابعة المشروبات', connection_type: 'usb', is_default: 0 },
      { id: 'desserts', name: 'طابعة الحلويات', connection_type: 'usb', is_default: 0 },
    ],
    stations: [
      { id: 'station-a', name: 'المشروبات', printer_id: 'drinks' },
      { id: 'station-b', name: 'الحلويات', printer_id: 'desserts' },
    ],
    customerPrinterId: 'customer',
    issues: [],
    detected: [
      { name: 'طابعة العملاء', status: 'idle' },
      { name: 'طابعة المشروبات', status: 'idle' },
      { name: 'طابعة الحلويات', status: 'idle' },
      { name: 'New Windows Queue', status: 'idle' },
    ],
    detectionSucceeded: true,
    statuses: [
      { printer_id: 'customer', state: 'available' },
      { printer_id: 'drinks', state: 'available' },
      { printer_id: 'desserts', state: 'available' },
    ],
  };
}
type Job = {
  id: string;
  tenant_id: string;
  order_number: string;
  bill_number?: string;
  document_type: 'receipt' | 'kot';
  printer_id: string;
  printer_name: string;
  station_name?: string;
  status: string;
  safe_to_retry: boolean;
  detail?: string;
  updated_at: string;
};
function activity(): Job[] {
  return [
    {
      id: 'ok',
      tenant_id: 'test',
      order_number: 'TEST-1042',
      bill_number: 'INV-1042',
      document_type: 'receipt',
      printer_id: 'customer',
      printer_name: 'طابعة العملاء',
      status: 'submitted',
      safe_to_retry: false,
      updated_at: '2027-01-01 10:00:00',
    },
    {
      id: 'failed',
      tenant_id: 'test',
      order_number: 'TEST-1043',
      document_type: 'kot',
      printer_id: 'drinks',
      printer_name: 'طابعة المشروبات',
      station_name: 'المشروبات',
      status: 'failed',
      safe_to_retry: true,
      detail: 'Mock queue unavailable',
      updated_at: '2027-01-01 10:01:00',
    },
  ];
}
async function setup(page: Page, { lang = 'en', status = 'failed', role = 'owner' } = {}) {
  let config = fixture();
  let jobs = activity();
  jobs[1].status = status;
  jobs[1].safe_to_retry = status === 'failed';
  const saves: unknown[] = [];
  const retries: { id: string; body: Record<string, unknown> }[] = [];
  const tests: string[] = [];
  let refreshes = 0;
  await page.addInitScript(() => {
    const probe = window as Window & { __dialogs?: number };
    probe.__dialogs = 0;
    window.open = (() => {
      probe.__dialogs = (probe.__dialogs ?? 0) + 1;
      return null;
    }) as typeof window.open;
    window.print = () => {
      probe.__dialogs = (probe.__dialogs ?? 0) + 1;
    };
  });
  await page.route('**/api/printer-assignments**', async (route) => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      saves.push(body);
      config = {
        ...config,
        customerPrinterId: body.customer.printerId,
        stations: config.stations.map((s) => ({
          ...s,
          printer_id: body.stations.find((v: { stationId: string }) => v.stationId === s.id)
            .destination.printerId,
        })),
      };
    } else refreshes++;
    await route.fulfill({ json: config });
  });
  await page.route('**/api/printers', (r) => r.fulfill({ json: { printers: config.printers } }));
  await page.route('**/api/printers/detect', (r) => r.fulfill({ json: { printers: [] } }));
  await page.route('**/api/printers/*/status', (r) =>
    r.fulfill({ json: { connection_type: 'usb', queue_status: 'idle', cause: null } }),
  );
  await page.route('**/api/printers/*/test', (r) => {
    tests.push(r.request().url());
    return r.fulfill({ json: { success: true } });
  });
  await page.route('**/api/print-jobs*', (r) =>
    r.fulfill({
      json: {
        jobs: new URL(r.request().url()).searchParams.get('view') === 'activity' ? jobs : [],
      },
    }),
  );
  await page.route('**/api/print-jobs/*/retry', async (r) => {
    const id = r.request().url().split('/').at(-2)!;
    retries.push({ id, body: r.request().postDataJSON() });
    expect(r.request().headers()['idempotency-key']).toBeTruthy();
    jobs = jobs.map((j) => (j.id === id ? { ...j, status: 'pending', safe_to_retry: false } : j));
    await r.fulfill({ json: { job: { id, status: 'pending' } } });
  });
  if (role === 'cashier') {
    const r = await page.request.post(BASE + '/api/staff', {
      headers: { Authorization: 'Bearer ' + getE2eToken() },
      data: {
        name: 'Printing Cashier',
        email: 'phase4-cashier@flo.local',
        password: E2E_PASSWORD,
        role: 'cashier',
      },
    });
    expect(r.ok(), await r.text()).toBeTruthy();
    const language = await page.request.put(BASE + '/api/settings/language', {
      headers: { Authorization: 'Bearer ' + getE2eToken() },
      data: { value: lang },
    });
    expect(language.ok(), await language.text()).toBeTruthy();
  }
  await loginWithPassword(page, role === 'owner' ? 'owner@flo.local' : 'phase4-cashier@flo.local');
  if (role === 'owner') await setLanguage(page, lang);
  await page.goto(`${BASE}/settings?tab=receipts-printers`);
  return {
    saves,
    retries,
    tests,
    get refreshes() {
      return refreshes;
    },
    setState(state: string) {
      config = {
        ...config,
        statuses: config.statuses.map((s, i) => ({ ...s, state: i === 1 ? state : s.state })),
      };
    },
  };
}
test('owner assigns dynamic destinations, refreshes status, saves, and explicitly tests one printer', async ({
  page,
}) => {
  const state = await setup(page);
  const card = page.getByTestId('printer-assignments');
  await expect(card).toBeVisible();
  await expect(card.getByRole('combobox')).toHaveCount(3);
  await expect(card.getByRole('option', { name: 'New Windows Queue' })).toHaveCount(3);
  await card.getByLabel('Kitchen station: المشروبات', { exact: true }).selectOption('id:desserts');
  await card.getByRole('button', { name: 'Save and verify assignments', exact: true }).click();
  await expect.poll(() => state.saves.length).toBe(1);
  expect(state.saves[0]).toMatchObject({
    customer: { printerId: 'customer' },
    stations: [
      { stationId: 'station-a', destination: { printerId: 'desserts' } },
      { stationId: 'station-b', destination: { printerId: 'desserts' } },
    ],
  });
  await page.reload();
  await expect(card.getByLabel('Kitchen station: المشروبات', { exact: true })).toHaveValue(
    'id:desserts',
  );
  const before = state.refreshes;
  await card.getByRole('button', { name: 'Refresh printers and status' }).click();
  await expect.poll(() => state.refreshes).toBeGreaterThan(before);
  await card.getByRole('button', { name: 'Test print: Customer receipt', exact: true }).click();
  await expect.poll(() => state.tests.length).toBe(1);
  expect(state.tests[0]).toContain('/customer/test');
  expect(await page.evaluate(() => (window as Window & { __dialogs?: number }).__dialogs)).toBe(0);
});
test('owner sees accurate states and Arabic RTL settings without success popups', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  const state = await setup(page, { lang: 'ar' });
  const card = page.getByTestId('printer-assignments');
  await expect(card.getByRole('heading', { name: 'تعيين الطابعات' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(card.getByTestId('assignment-status-customer')).toHaveText('طابور الطباعة متاح');
  fs.mkdirSync(screenshotDir, { recursive: true });
  await page
    .getByTestId('printer-setup')
    .screenshot({ path: path.join(screenshotDir, 'owner-settings-ar.png') });
  for (const [status, label] of [
    ['offline', 'غير متصلة أو تحتاج إلى تدخل'],
    ['unavailable', 'طابور مفقود أو يتعذر الوصول إليه'],
    ['unknown', 'التوفر غير معروف'],
  ]) {
    state.setState(status);
    await card.getByRole('button', { name: 'تحديث الطابعات والحالة' }).click();
    await expect(card.getByTestId('assignment-status-station-a')).toHaveText(label);
  }
  await page
    .getByTestId('printer-setup')
    .screenshot({ path: path.join(screenshotDir, 'owner-status-ar.png') });
});
test('owner activity retries only the failed destination without printer selection', async ({
  page,
}) => {
  const state = await setup(page);
  const activity = page.getByTestId('printing-activity');
  await expect(
    activity.getByText('Submitted - paper not confirmed', { exact: true }),
  ).toBeVisible();
  const row = activity.getByTestId('printing-activity-job').filter({ hasText: 'TEST-1043' });
  await row.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.poll(() => state.retries.length).toBe(1);
  expect(state.retries[0]).toEqual({
    id: 'failed',
    body: { tenant_id: 'test', confirmCheckedPaper: false },
  });
  await expect(row.getByText('Pending', { exact: true })).toBeVisible();
  expect(state.tests.length).toBe(0);
});
test('uncertain owner activity requires paper confirmation and renders recovery in RTL', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  const state = await setup(page, { lang: 'ar', status: 'uncertain' });
  const row = page.getByTestId('printing-activity-job').filter({ hasText: 'TEST-1043' });
  const button = row.getByRole('button', { name: 'إعادة طباعة مؤكدة دون فتح الدرج', exact: true });
  await expect(button).toBeDisabled();
  await button.scrollIntoViewIfNeeded();
  fs.mkdirSync(screenshotDir, { recursive: true });
  await page
    .getByTestId('printer-setup')
    .screenshot({ path: path.join(screenshotDir, 'owner-recovery-ar.png') });
  await row.getByRole('checkbox').check();
  await button.click();
  await expect.poll(() => state.retries.length).toBe(1);
  expect(state.retries[0].body.confirmCheckedPaper).toBe(true);
  expect(await page.evaluate(() => (window as Window & { __dialogs?: number }).__dialogs)).toBe(0);
});
test('cashier cannot configure printers and retries an Arabic failure without choosing a printer', async ({
  page,
}) => {
  const state = await setup(page, { role: 'cashier', lang: 'ar' });
  await expect(page.getByTestId('printer-setup')).toHaveCount(0);
  expect(state.saves).toHaveLength(0);
  await page.route('**/api/print-jobs', (route) =>
    route.fulfill({ json: { jobs: state.retries.length ? [] : [activity()[1]] } }),
  );
  const card = page.getByTestId('print-job-notification');
  await expect(card).toBeVisible();
  await expect(card.getByRole('combobox')).toHaveCount(0);
  fs.mkdirSync(screenshotDir, { recursive: true });
  await card.screenshot({ path: path.join(screenshotDir, 'cashier-recovery-ar.png') });
  await card.getByRole('button', { name: 'إعادة المحاولة', exact: true }).click();
  await expect.poll(() => state.retries.length).toBe(1);
  expect(state.retries[0].body).not.toHaveProperty('printerId');
  expect(await page.evaluate(() => (window as Window & { __dialogs?: number }).__dialogs)).toBe(0);
});
