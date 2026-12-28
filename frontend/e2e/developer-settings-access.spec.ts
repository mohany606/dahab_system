import { test, expect, type Page } from '@playwright/test';
import { E2E_BASE_URL as BASE } from './helpers/urls';

async function startDeveloperTestSession(page: Page): Promise<void> {
  const role = 'owner';
  await page.addInitScript(() => {
    localStorage.setItem('token', 'developer-settings-access-token');
  });
  let restrictPermissions = false;
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') {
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
              ...(restrictPermissions ? { permission_ids: ['settings.view'] } : {}),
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
    if (path === '/api/settings/cloud/account') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ cloud_account_available: false, email: null, verified: false }),
      });
      return;
    }
    if (path === '/api/settings/cloud') {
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
  restrictPermissions = true;
  await page.goto(`${BASE}/settings`);
  await expect(page.getByRole('heading', { name: 'Store Details', exact: true })).toBeVisible();
}

test('shows Developer Options as the final item in Owner Settings', async ({ page }) => {
  await startDeveloperTestSession(page);

  await expect(page.getByText('Owner Settings', { exact: true })).toBeVisible();
  await expect(page.getByTestId('developer-options-nav')).toBeVisible();
  const settingsNav = page.getByTestId('developer-options-nav').locator('xpath=ancestor::nav');
  await expect(settingsNav.getByRole('button').last()).toHaveAttribute(
    'data-testid',
    'developer-options-nav',
  );
  await expect(page.locator('[data-tour="settings-tab-ai"]')).toHaveCount(0);
});

test('passkey prompt reports incorrect values and can be cancelled without unlocking', async ({
  page,
}) => {
  await startDeveloperTestSession(page);

  await page.getByTestId('developer-options-nav').click();
  const prompt = page.getByTestId('developer-passkey-dialog');
  await expect(prompt).toBeVisible();
  await page.getByTestId('developer-passkey-input').fill('1234');
  await page.getByTestId('developer-passkey-submit').click();
  await expect(page.getByTestId('developer-passkey-error')).toHaveText(
    'Incorrect passkey. Try again.',
  );
  await expect(prompt).toBeVisible();

  await prompt.getByRole('button', { name: 'Cancel' }).click();
  await expect(prompt).toBeHidden();
  await expect(page.locator('[data-tour="settings-tab-ai"]')).toHaveCount(0);
});

test('unlocks all settings tabs and owner options after accepting the passkey', async ({
  page,
}) => {
  await startDeveloperTestSession(page);

  await page.getByTestId('developer-options-nav').click();
  await page.getByTestId('developer-passkey-input').fill('0000');
  await page.getByTestId('developer-passkey-submit').click();

  await expect(page.getByTestId('developer-passkey-dialog')).toBeHidden();
  await expect(page.getByTestId('developer-options-content')).toBeVisible();
  await expect(page.getByTestId('settings-read-only-notice')).toHaveCount(0);
  for (const tab of [
    'appearance',
    'tax',
    'demo',
    'qr-menu',
    'online-ordering',
    'customers',
    'mobile-access',
    'data',
    'integrations',
    'ai',
  ]) {
    await expect(page.locator(`[data-tour="settings-tab-${tab}"]`)).toBeVisible();
  }
});
