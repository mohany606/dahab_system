import { test, expect, type Page } from '@playwright/test';
import { E2E_BASE_URL as BASE } from './helpers/urls';
import {
  E2E_PASSWORD,
  getE2eToken,
  loginWithPassword,
  setLanguage,
  setOrdersLayout,
} from './helpers/test-auth';

const setupHeaders = { Authorization: `Bearer ${getE2eToken()}` };
let originalDiscount: Record<string, unknown>;
let originalLanguage = 'en';
let originalLayout = 'split';
const createdStaff: string[] = [];

test.afterEach(async ({ request }) => {
  if (originalDiscount) {
    expect(
      (
        await request.put(`${BASE}/api/settings/discount`, {
          headers: setupHeaders,
          data: originalDiscount,
        })
      ).ok(),
    ).toBeTruthy();
  }
  for (const [key, value] of [
    ['language', originalLanguage],
    ['orders_layout', originalLayout],
  ]) {
    expect(
      (
        await request.put(`${BASE}/api/settings/${key}`, { headers: setupHeaders, data: { value } })
      ).ok(),
    ).toBeTruthy();
  }
  for (const id of createdStaff.splice(0)) {
    expect(
      (await request.post(`${BASE}/api/staff/${id}/deactivate`, { headers: setupHeaders })).ok(),
    ).toBeTruthy();
  }
});

async function rejectAndRetry(page: Page) {
  const modal = page.getByTestId('owner-pin-authorization-modal');
  const input = modal.locator('input');
  for (let attempt = 0; attempt < 12; attempt++) {
    await input.fill('9999');
    const response = page.waitForResponse('**/api/owner-pin/authorize');
    await input.press('Enter');
    expect((await response).status()).toBe(403);
    await expect(modal.getByRole('alert')).toHaveText('رمز المالك غير صحيح.');
    await expect(input).toBeEnabled();
  }
  await input.fill('4258');
  await expect(modal.getByRole('button', { name: 'تفويض', exact: true })).toBeEnabled();
  let submissions = 0;
  await page.route('**/api/owner-pin/authorize', async (route) => {
    submissions++;
    await new Promise((resolve) => setTimeout(resolve, 200));
    await route.continue();
  });
  await modal.getByRole('button', { name: 'تفويض', exact: true }).evaluate((button) => {
    for (let i = 0; i < 10; i++) (button as HTMLButtonElement).click();
  });
  await expect(modal).toBeHidden();
  expect(submissions).toBe(1);
  await page.unroute('**/api/owner-pin/authorize');
}

test('Arabic Owner PIN retries preserve cancellation, edit and discount workflows', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const headers = setupHeaders;
  originalDiscount = await (
    await page.request.get(`${BASE}/api/settings/discount`, { headers })
  ).json();
  originalLanguage = (
    await (await page.request.get(`${BASE}/api/settings/language`, { headers })).json()
  ).setting.value;
  originalLayout = (
    await (await page.request.get(`${BASE}/api/settings/orders_layout`, { headers })).json()
  ).setting.value;
  const configured = await page.request.post(`${BASE}/api/staff`, {
    headers,
    data: {
      name: 'PIN retry owner',
      email: `pin-owner-${Date.now()}@flo.local`,
      password: E2E_PASSWORD,
      role: 'owner',
      pin: '4258',
    },
  });
  expect(configured.ok()).toBeTruthy();
  createdStaff.push((await configured.json()).staff.id);
  const settings = await page.request.put(`${BASE}/api/settings/discount`, {
    headers,
    data: { discount_mode: 'both', discount_requires_approval: false },
  });
  expect(settings.ok()).toBeTruthy();
  await setLanguage(page, 'ar', BASE);
  await setOrdersLayout(page, 'cards', BASE, getE2eToken());
  const createOrder = async () => {
    const created = await page.request.post(`${BASE}/api/orders`, {
      headers,
      data: { type: 'takeaway', items: [{ product_id: 'e2e-product', quantity: 2 }] },
    });
    expect(created.status()).toBe(201);
    const { order } = await created.json();
    const generated = await page.request.post(`${BASE}/api/bills/generate`, {
      headers,
      data: { order_id: order.id },
    });
    expect(generated.ok()).toBeTruthy();
    return { order, bill: (await generated.json()).bill };
  };
  const cancel = await createOrder();
  const edit = await createOrder();
  const discount = await createOrder();
  const cashierEmail = `pin-retry-${Date.now()}@flo.local`;
  const staff = await page.request.post(`${BASE}/api/staff`, {
    headers,
    data: {
      name: 'PIN retry cashier',
      email: cashierEmail,
      password: E2E_PASSWORD,
      role: 'cashier',
    },
  });
  expect(staff.ok()).toBeTruthy();
  createdStaff.push((await staff.json()).staff.id);
  await loginWithPassword(page, cashierEmail);
  await page.goto(`${BASE}/pos/`);
  await page.getByTestId('owner-order-cancel-button').click();
  await rejectAndRetry(page);
  await expect(page.getByTestId('owner-order-cancellation-modal')).toBeVisible();
  await page.getByTestId(`owner-order-cancel-select-${cancel.order.id}`).click();
  await page.getByLabel('سبب الإلغاء', { exact: true }).fill('Retry regression');
  const cancelled = page.waitForResponse(`**/api/orders/${cancel.order.id}/cancel`);
  await page.getByTestId('secure-order-cancel-confirm').click();
  expect((await cancelled).ok()).toBeTruthy();
  await page.keyboard.press('Escape');

  await page.getByTestId('owner-order-edit-button').click();
  await rejectAndRetry(page);
  const invoice = page.getByTestId('owner-order-invoice-number');
  await invoice.fill(String(edit.bill.bill_number).split('-').at(-1)!);
  await invoice.press('Enter');
  const quantity = page.getByTestId('secure-order-edit-quantity').first();
  await expect(quantity).toHaveValue('2');
  await quantity.fill('3');
  await page.getByTestId('secure-order-edit-notes').first().fill('Preserved draft');
  await page.route(
    `**/api/orders/${edit.order.id}/edit`,
    async (route) => {
      await route.fulfill({
        status: 403,
        json: { error: 'Owner authorization required', code: 'owner_authorization_invalid' },
      });
    },
    { times: 1 },
  );
  await page.getByTestId('secure-order-edit-save').click();
  await page
    .getByRole('dialog', { name: 'تأكيد تعديل الطلب' })
    .getByRole('button', { name: 'حفظ', exact: true })
    .click();
  await rejectAndRetry(page);
  await expect(quantity).toHaveValue('3');
  await expect(page.getByTestId('secure-order-edit-notes').first()).toHaveValue('Preserved draft');
  const saved = page.waitForResponse(`**/api/orders/${edit.order.id}/edit`);
  await page.getByTestId('secure-order-edit-save').click();
  await page
    .getByRole('dialog', { name: 'تأكيد تعديل الطلب' })
    .getByRole('button', { name: 'حفظ', exact: true })
    .click();
  expect((await saved).ok()).toBeTruthy();
  await page.keyboard.press('Escape');

  await page.goto(`${BASE}/orders/`);
  await page.locator('input').first().fill(discount.order.order_number);
  await page.getByRole('button', { name: 'الخروج', exact: true }).click();
  await page.getByTestId('col1-tab-discount').click();
  const discountInput = page.locator('input[type="number"][max="100"]');
  await discountInput.fill('10');
  await page
    .getByRole('button', { name: 'تطبيق الخصم', exact: true })
    .and(page.locator('[data-slot="button"]'))
    .click();
  const discountApplied = page.waitForResponse(`**/api/orders/${discount.order.id}/discount`);
  await rejectAndRetry(page);
  expect((await discountApplied).ok()).toBeTruthy();
  await expect(discountInput).toHaveValue('10');
  const read = await page.request.get(`${BASE}/api/orders/${discount.order.id}`, { headers });
  expect(Number((await read.json()).order.discount_amount)).toBeGreaterThan(0);
});
