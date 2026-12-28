import { test, expect, type Page } from '@playwright/test';
import { E2E_BASE_URL as BASE } from './helpers/urls';
import { NORMAL_STAFF_SETTINGS_TABS } from '../src/lib/owner-settings-access';

const HIDDEN_STAFF_TABS = [
  'store',
  'tax',
  'sounds',
  'demo',
  'kitchen-stations',
  'whatsapp',
  'qr-menu',
  'online-ordering',
  'counters',
  'customers',
  'loyalty',
  'discounts',
  'mobile-access',
  'data',
  'integrations',
  'ai',
  'privacy',
  'updates',
  'about',
] as const;

async function startStaffSettingsSession(
  page: Page,
  role: 'manager' | 'cashier' | 'server' | 'chef',
  path = '/settings',
): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem('token', 'staff-settings-access-token');
  });
  await page.route('**/api/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/api/auth/me') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          user: {
            id: `e2e-${role}`,
            name: `E2E ${role}`,
            email: `${role}@flo.local`,
            role,
            category_ids: [],
          },
          tenants: [
            {
              id: 1,
              business_name: 'E2E Cafe',
              role,
              plan: 'free',
              status: 'active',
              business_type: 'restaurant',
              language: 'en',
            },
          ],
        }),
      });
      return;
    }
    if (pathname === '/api/settings/kds_enabled') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ setting: { value: 'true' } }),
      });
      return;
    }
    if (pathname === '/api/settings/server_app_enabled') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ setting: { value: 'true' } }),
      });
      return;
    }
    if (pathname === '/api/payment-methods') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ payment_methods: [] }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });

  await page.goto(`${BASE}/auth/login`);
  await page.waitForURL((url) => !url.pathname.includes('/auth/login'), { timeout: 20_000 });
  await page.goto(`${BASE}${path}`);
  await expect(page.locator('[data-setting-section="account-details"]')).toBeVisible();
}

for (const role of ['cashier', 'manager', 'server', 'chef'] as const) {
  test(`normal staff (${role}) sees only allowed staff tabs and no Owner Settings or Developer Options`, async ({
    page,
  }) => {
    await startStaffSettingsSession(page, role);

    for (const tab of NORMAL_STAFF_SETTINGS_TABS) {
      await expect(page.locator(`[data-tour="settings-tab-${tab}"]`)).toBeVisible();
    }

    for (const tab of HIDDEN_STAFF_TABS) {
      await expect(page.locator(`[data-tour="settings-tab-${tab}"]`)).toHaveCount(0);
    }

    await expect(page.getByText('Owner Settings', { exact: true })).toHaveCount(0);
    await expect(page.getByTestId('developer-options-nav')).toHaveCount(0);
  });
}

test('normal staff sees only daily-use sections inside POS, KDS, Tableside, Printing, and Payments tabs', async ({
  page,
}) => {
  await startStaffSettingsSession(page, 'cashier');

  // Account details visible, owner contact email hidden
  await expect(page.locator('[data-setting-section="account-details"]')).toBeVisible();
  await expect(page.locator('[data-setting-section="account-contact-email"]')).toHaveCount(0);

  // Appearance visible
  await page.locator('[data-tour="settings-tab-appearance"]').click();
  await expect(page.locator('[data-setting-section="appearance-theme"]')).toBeVisible();
  await expect(page.locator('[data-setting-section="orders-layout"]')).toBeVisible();
  await expect(page.locator('[data-setting-section="pos-sorting"]')).toBeVisible();

  // POS Workflow: daily-use only (display & pairing visible; policy, refund, charges hidden)
  await page.locator('[data-tour="settings-tab-pos"]').click();
  await expect(page.locator('[data-setting-section="pos-display"]')).toBeVisible();
  await expect(page.locator('[data-setting-section="pos-pairing"]')).toBeVisible();
  await expect(page.locator('[data-setting-section="pos-workflow"]')).toHaveCount(0);
  await expect(page.getByTestId('setting-refund-manager-enabled')).toHaveCount(0);
  await expect(page.locator('[data-setting-section="charges-surcharges"]')).toHaveCount(0);

  // KDS & Customer Display: pairing, default view, customer display visible; enable/policy hidden
  await page.locator('[data-tour="settings-tab-kds"]').click();
  await expect(page.locator('[data-setting-section="kds-pairing"]')).toBeVisible();
  await expect(page.locator('[data-setting-section="kds-default-view"]')).toBeVisible();
  await expect(page.locator('[data-setting-section="customer-display"]')).toBeVisible();
  await expect(page.locator('[data-setting-section="kds-enable"]')).toHaveCount(0);
  await expect(page.locator('[data-setting-section="kds-require-delivered"]')).toHaveCount(0);

  // Tableside Ordering: pairing visible; enable/network/bill printing hidden
  await page.locator('[data-tour="settings-tab-server-app"]').click();
  await expect(page.locator('[data-setting-section="server-app-pairing"]')).toBeVisible();
  await expect(page.locator('[data-setting-section="server-app-enable"]')).toHaveCount(0);
  await expect(page.locator('[data-setting-section="secure-network"]')).toHaveCount(0);
  await expect(page.locator('[data-setting-section="server-app-printing"]')).toHaveCount(0);

  // Receipts & Printers: basic printing & KOT visible; hardware, cash drawer, languages, content, WhatsApp, template hidden
  await page.locator('[data-tour="settings-tab-receipts-printers"]').click();
  await expect(page.locator('[data-setting-section="printing-options"]')).toBeVisible();
  await expect(page.locator('[data-setting-section="kot-printing"]')).toBeVisible();
  await expect(page.locator('[data-setting-section="printers-hardware"]')).toHaveCount(0);
  await expect(page.locator('[data-setting-section="cash-drawer"]')).toHaveCount(0);
  await expect(page.locator('[data-setting-section="receipt-languages"]')).toHaveCount(0);
  await expect(page.locator('[data-setting-section="bill-content"]')).toHaveCount(0);
  await expect(page.locator('[data-setting-section="whatsapp-sharing"]')).toHaveCount(0);
  await expect(page.locator('[data-setting-section="bill-template"]')).toHaveCount(0);

  // Payments: split checks & card transaction IDs visible; methods CRUD & shift rules hidden
  await page.locator('[data-tour="settings-tab-payments"]').click();
  await expect(page.locator('[data-setting-section="split-checks"]')).toBeVisible();
  await expect(page.locator('[data-setting-section="card-transaction-id"]')).toBeVisible();
  await expect(page.locator('[data-setting-section="payment-methods"]')).toHaveCount(0);
  await expect(page.locator('[data-setting-section="require-open-shift"]')).toHaveCount(0);
  await expect(page.locator('[data-setting-section="one-shift-per-staff"]')).toHaveCount(0);
});

test('visiting restricted tabs or searching restricted settings as normal staff stays restricted', async ({
  page,
}) => {
  await startStaffSettingsSession(page, 'cashier', '/settings?tab=store');
  await expect(page.locator('[data-setting-section="account-details"]')).toBeVisible();
  await expect(page.locator('[data-tour="settings-tab-store"]')).toHaveCount(0);

  await page.goto(`${BASE}/settings?tab=tax`);
  await expect(page.locator('[data-setting-section="account-details"]')).toBeVisible();
  await expect(page.locator('[data-tour="settings-tab-tax"]')).toHaveCount(0);

  await page.goto(`${BASE}/settings?tab=developer-options`);
  await expect(page.locator('[data-setting-section="account-details"]')).toBeVisible();
  await expect(page.getByTestId('developer-options-nav')).toHaveCount(0);
  await expect(page.getByTestId('developer-options-content')).toHaveCount(0);

  // Searching restricted settings returns no results
  const searchInput = page.getByTestId('settings-search-input');
  await searchInput.fill('master pin');
  await expect(page.getByTestId('settings-search-empty')).toBeVisible();

  // Searching staff-visible Appearance setting works even without settings.manage
  await searchInput.fill('dark mode');
  await expect(page.getByTestId('settings-search-result-appearance-theme')).toBeVisible();
});
