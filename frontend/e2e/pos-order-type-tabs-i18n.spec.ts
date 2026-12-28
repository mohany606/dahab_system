import { test, expect, type Locator } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { E2E_BASE_URL as BASE } from './helpers/urls';
import { loginWithPassword, setLanguage } from './helpers/test-auth';

const messages = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.resolve(__dirname, `../src/lib/i18n/messages/${locale}.json`), 'utf8'),
  );

async function checkButtons(cart: Locator, labels: string[], rtl: boolean) {
  const strip = cart.getByTestId('pos-order-type-tabs');
  await expect(strip.getByRole('button')).toHaveCount(2);
  const boxes = [];
  for (const label of labels) {
    const button = strip.getByRole('button', { name: label, exact: true });
    await expect(button).toBeVisible();
    await expect(button.locator('svg')).toBeVisible();
    await expect(button.locator('span')).toBeVisible();
    const box = await button.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(56);
    const metrics = await button.evaluate((el) => ({
      overflow: el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1,
      hiddenLabel: el.querySelector('span')?.classList.contains('sr-only'),
    }));
    expect(metrics.overflow).toBe(false);
    expect(metrics.hiddenLabel).toBe(false);
    boxes.push(box!);
  }
  if (rtl) expect(boxes[1].x + boxes[1].width).toBeLessThanOrEqual(boxes[0].x + 1);
  else expect(boxes[0].x + boxes[0].width).toBeLessThanOrEqual(boxes[1].x + 1);
}

test('POS shows two touch-friendly translated order types with unchanged fields in RTL and LTR', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginWithPassword(page, 'owner@flo.local');
  try {
    for (const locale of ['ar', 'en', 'de', 'ta', 'tr']) {
      const { pos } = messages(locale);
      const labels = [pos.orderTypeDineIn, pos.orderTypeDelivery];
      await setLanguage(page, locale);
      await page.goto(`${BASE}/pos`);
      await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
      const cart = page.getByTestId('cart-shell').first();
      await expect(cart).toBeVisible();
      await checkButtons(cart, labels, locale === 'ar');
      await expect(page.locator('nav a[href="/channel-orders"]')).toHaveCount(0);
      const strip = cart.getByTestId('pos-order-type-tabs');
      await strip.getByRole('button', { name: labels[1], exact: true }).click();
      await expect(strip.getByRole('button', { name: labels[1], exact: true })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await cart.getByTestId('pos-order-details-summary').click();
      await expect(page.getByTestId('pos-delivery-address-input')).toBeVisible();
      await expect(page.getByTestId('pos-delivery-phone-input')).toBeVisible();
      await page.keyboard.press('Escape');
      await strip.getByRole('button', { name: labels[0], exact: true }).click();
      await expect(strip.getByRole('button', { name: labels[0], exact: true })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(cart.getByRole('spinbutton', { name: pos.pax, exact: true })).toBeVisible();
      await expect(cart.getByTestId('pos-delivery-address-input')).toHaveCount(0);
    }
    await setLanguage(page, 'ar');
    await page.setViewportSize({ width: 320, height: 667 });
    await page.goto(`${BASE}/pos`);
    await page.locator('button.fixed.md\\:hidden').first().click();
    const cart = page.locator('[data-slot="drawer-content"] [data-testid="cart-shell"]');
    await expect(cart).toBeVisible();
    const { pos } = messages('ar');
    await checkButtons(cart, [pos.orderTypeDineIn, pos.orderTypeDelivery], true);
    for (const label of [pos.orderTypeDelivery, pos.orderTypeDineIn]) {
      const button = cart
        .getByTestId('pos-order-type-tabs')
        .getByRole('button', { name: label, exact: true });
      await button.click();
      await expect(button).toHaveAttribute('aria-pressed', 'true');
    }
  } finally {
    await setLanguage(page, 'en');
  }
});
