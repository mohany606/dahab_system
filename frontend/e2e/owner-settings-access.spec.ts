import { test, expect, type Page } from '@playwright/test';
import { E2E_BASE_URL as BASE } from './helpers/urls';
import { OWNER_SETTINGS_TABS, OWNER_STAFF_SETTINGS_TABS } from '../src/lib/owner-settings-access';

const HIDDEN_OWNER_TABS = [
  'tax',
  'sounds',
  'demo',
  'whatsapp',
  'online-ordering',
  'customers',
  'integrations',
  'ai',
  'privacy',
  'updates',
  'about',
] as const;

async function startOwnerSettingsSession(page: Page, path = '/settings'): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem('token', 'owner-settings-access-token');
  });
  await page.route('**/api/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/api/auth/me') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          user: {
            id: 'e2e-owner',
            name: 'E2E Owner',
            email: 'owner@flo.local',
            role: 'owner',
            category_ids: [],
          },
          tenants: [
            {
              id: 1,
              business_name: 'E2E Cafe',
              role: 'owner',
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
    if (pathname === '/api/settings/cloud/account') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ cloud_account_available: false, email: null, verified: false }),
      });
      return;
    }
    if (pathname === '/api/settings/cloud') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          cloud_registration_status: 'unregistered',
          cloud_deletion_status: '',
        }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });

  await page.goto(`${BASE}/auth/login`);
  await page.waitForURL(/\/pos(?:\/|$)/, { timeout: 20_000 });
  await page.goto(`${BASE}${path}`);
  await expect(page.getByRole('heading', { name: 'Store Details', exact: true })).toBeVisible();
}

test('owner sees both owner and staff settings lists plus Developer Options last', async ({
  page,
}) => {
  await startOwnerSettingsSession(page);

  const expectedTabs = new Set<string>([...OWNER_SETTINGS_TABS, ...OWNER_STAFF_SETTINGS_TABS]);
  for (const tab of expectedTabs) {
    await expect(page.locator(`[data-tour="settings-tab-${tab}"]`)).toBeVisible();
  }

  await expect(page.getByTestId('developer-options-nav')).toBeVisible();
  const settingsNav = page.getByTestId('developer-options-nav').locator('xpath=ancestor::nav');
  await expect(settingsNav.getByRole('button').last()).toHaveAttribute(
    'data-testid',
    'developer-options-nav',
  );
});

test('owner cannot see tax configuration or other non-whitelisted settings tabs', async ({
  page,
}) => {
  await startOwnerSettingsSession(page);

  for (const tab of HIDDEN_OWNER_TABS) {
    await expect(page.locator(`[data-tour="settings-tab-${tab}"]`)).toHaveCount(0);
  }
});

test('visiting /settings?tab=tax as owner falls back to Store Details', async ({ page }) => {
  await startOwnerSettingsSession(page, '/settings?tab=tax');

  await expect(page.getByRole('heading', { name: 'Store Details', exact: true })).toBeVisible();
  await expect(page.locator('[data-tour="settings-tab-tax"]')).toHaveCount(0);
});

test('searching "tax" as owner does not expose tax configuration tab results', async ({ page }) => {
  await startOwnerSettingsSession(page);

  const searchInput = page.getByTestId('settings-search-input');
  await searchInput.fill('tax');
  const results = page.locator('[data-testid^="settings-search-result-"]');
  const count = await results.count();
  for (let i = 0; i < count; i += 1) {
    const text = (await results.nth(i).innerText()).toLowerCase();
    expect(text).not.toContain('tax configuration');
  }
  await expect(page.locator('[data-tour="settings-tab-tax"]')).toHaveCount(0);
});
