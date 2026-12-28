import { test, expect } from '@playwright/test';
import { E2E_BASE_URL as BASE } from './helpers/urls';
import { getE2eToken, loginWithPassword, setLanguage } from './helpers/test-auth';

for (const role of ['owner', 'manager', 'server']) {
  test(`Arabic sidebar hides Inventory and Expenses only for owner: ${role}`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await setLanguage(page, 'ar');
    try {
      await loginWithPassword(page, `${role}@flo.local`);
      await page.goto(`${BASE}/pos`);
      await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
      const nav = page.locator('[data-slot="sidebar-content"] nav');
      await expect(nav).toBeVisible();
      for (const href of ['/inventory', '/expenses']) {
        const link = nav.locator(`a[href="${href}"], a[href="${href}/"]`);
        if (role === 'manager') {
          await expect(link).toBeVisible();
          await link.click();
          await expect(page).toHaveURL(new RegExp(`${href}/?$`));
          await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        } else {
          await expect(link).toHaveCount(0);
        }
      }
      await expect(nav.locator('li').filter({ hasNot: page.locator('a') })).toHaveCount(0);
      if (role === 'owner') {
        const sidebar = page.locator('[data-slot="sidebar-container"]');
        const box = await sidebar.boundingBox();
        expect(box!.x + box!.width).toBeGreaterThan(1275);
        const hrefs = await nav
          .locator('a')
          .evaluateAll((links) => links.map((link) => link.getAttribute('href')!));
        expect(hrefs.map((href) => href.replace(/\/(?=\?|$)/, ''))).toEqual(
          expect.arrayContaining(['/pos', '/orders', '/products', '/customers', '/settings']),
        );
        for (const href of hrefs) {
          await nav.locator(`a[href="${href}"]`).click();
          await expect
            .poll(() => {
              const url = new URL(page.url());
              return url.pathname.replace(/\/$/, '') + url.search;
            })
            .toBe(href.replace(/\/(?=\?|$)/, ''));
          await expect(nav).toBeVisible();
        }
        for (const href of ['/inventory', '/expenses']) {
          await page.goto(`${BASE}${href}`);
          await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
          await expect(nav.locator(`a[href="${href}"], a[href="${href}/"]`)).toHaveCount(0);
        }
      }
    } finally {
      const response = await page.request.put(`${BASE}/api/settings/language`, {
        headers: { Authorization: `Bearer ${getE2eToken()}` },
        data: { value: 'en' },
      });
      expect(response.ok()).toBeTruthy();
    }
  });
}
