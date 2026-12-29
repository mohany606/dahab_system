import { test, expect } from '@playwright/test';
import { E2E_BASE_URL as BASE } from './helpers/urls';
import { loginWithPassword } from './helpers/test-auth';

test('owner dashboard omits profitability cards and keeps the other sections', async ({ page }) => {
  await loginWithPassword(page, 'owner@flo.local');
  await page.goto(`${BASE}/dashboard`);

  await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
  await expect(page.getByText("Today's Sales", { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Recent Orders' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Top Products Today' })).toBeVisible();
  await expect(page.locator('[data-tour="dashboard-period"]')).toBeVisible();
  await expect(page.locator('[data-tour="dashboard-close-shift"]')).toBeVisible();
  await expect(page.locator('[data-tour="dashboard-export"]')).toBeVisible();

  await expect(page.getByText('Ingredient Cost', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Gross Profit', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Gross Margin', { exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Month', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Month Orders' })).toBeVisible();
  await page.getByRole('button', { name: 'Day', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Recent Orders' })).toBeVisible();
});
