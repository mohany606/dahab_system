import { test as base, expect } from '@playwright/test';
import { E2E_BASE_URL } from './urls';
import type { Page } from '@playwright/test';
import { E2E_PASSWORD, getE2eToken } from './test-auth';

/** Printing flows require a real open shift in the isolated E2E store. */
export const test = base.extend<{ printingShift: void }>({
  printingShift: [
    async ({ request }, use) => {
      const headers = {
        Authorization: `Bearer ${getE2eToken('e2e-manager', 'manager@flo.local', 'manager')}`,
      };
      const current = await request.get(`${E2E_BASE_URL}/api/cash-sessions/current`, { headers });
      expect(current.ok()).toBeTruthy();
      if ((await current.json())?.status !== 'open') {
        const opened = await request.post(`${E2E_BASE_URL}/api/cash-sessions/open`, {
          headers,
          data: { opening_float_cents: 0 },
        });
        expect(opened.ok(), await opened.text()).toBeTruthy();
      }
      await use();
    },
    { auto: true },
  ],
});

export { expect };
export type { Page } from '@playwright/test';

/** A real session-bound Owner grant, scoped to this discount in the isolated store. */
export async function applyPrintingFixtureDiscount(page: Page, orderId: number) {
  const ownerHeaders = { Authorization: 'Bearer ' + getE2eToken() };
  const set = await page.request.put(E2E_BASE_URL + '/api/staff/e2e-owner', {
    headers: ownerHeaders,
    data: { pin: '2468' },
  });
  expect(set.ok(), await set.text()).toBeTruthy();
  try {
    const login = await page.request.post(E2E_BASE_URL + '/api/auth/login', {
      data: { email: 'manager@flo.local', password: E2E_PASSWORD },
    });
    expect(login.ok(), await login.text()).toBeTruthy();
    const headers = { Authorization: 'Bearer ' + (await login.json()).access_token };
    const grant = await page.request.post(E2E_BASE_URL + '/api/owner-pin/authorize', {
      headers,
      data: { pin: '2468', operation: 'order.discount.apply', orderId },
    });
    expect(grant.ok(), await grant.text()).toBeTruthy();
    const discounted = await page.request.patch(
      E2E_BASE_URL + '/api/orders/' + orderId + '/discount',
      {
        headers,
        data: {
          discount_type: 'percentage',
          discount_value: 10,
          authorization: (await grant.json()).authorization,
        },
      },
    );
    expect(discounted.ok(), await discounted.text()).toBeTruthy();
  } finally {
    const cleared = await page.request.put(E2E_BASE_URL + '/api/staff/e2e-owner', {
      headers: { Authorization: 'Bearer ' + getE2eToken() },
      data: { pin: null },
    });
    expect(cleared.ok(), await cleared.text()).toBeTruthy();
  }
}
