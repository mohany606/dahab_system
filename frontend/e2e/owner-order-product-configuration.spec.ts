import { test, expect, type Locator } from '@playwright/test';
import { E2E_BASE_URL as BASE } from './helpers/urls';
import { E2E_PASSWORD, getE2eToken, loginWithPassword } from './helpers/test-auth';

for (const viewport of [
  { width: 1280, height: 720 },
  { width: 1024, height: 768 },
]) {
  test(`Arabic owner edit product dialogs at ${viewport.width}x${viewport.height}`, async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize(viewport);
    const headers = { Authorization: `Bearer ${getE2eToken()}` };
    const suffix = `${Date.now()}-${viewport.width}`;
    const staffIds: string[] = [];
    const productIds: string[] = [];
    let groupId: string | undefined;
    const languageResponse = await request.get(`${BASE}/api/settings/language`, { headers });
    expect(languageResponse.ok()).toBeTruthy();
    const originalLanguage = (await languageResponse.json()).setting.value;
    const addonName = `Cream ${suffix}`;

    try {
      for (const role of ['owner', 'cashier']) {
        const response = await request.post(`${BASE}/api/staff`, {
          headers,
          data: {
            name: `Dialog ${role}`,
            email: `${role}-${suffix}@flo.local`,
            password: E2E_PASSWORD,
            role,
            ...(role === 'owner' ? { pin: '4258' } : {}),
          },
        });
        expect(response.status()).toBe(201);
        staffIds.push((await response.json()).staff.id);
      }
      const groupResponse = await request.post(`${BASE}/api/addon-groups`, {
        headers,
        data: {
          name: `Extras ${suffix}`,
          is_required: false,
          min_selection: 0,
          max_selection: 5,
          allow_multiple_quantities: true,
          addons: [{ name: addonName, price: 7 }],
        },
      });
      expect(groupResponse.status()).toBe(201);
      groupId = (await groupResponse.json()).addon_group.id;
      const products: Record<string, { id: string; name: string }> = {};
      for (const [kind, price, variants, addons] of [
        ['plain', 30, false, false],
        ['sizes', 40, true, false],
        ['addons', 50, false, true],
        ['both', 60, true, true],
      ] as const) {
        const response = await request.post(`${BASE}/api/products`, {
          headers,
          data: {
            name: `Dialog ${kind} ${suffix}`,
            category_id: 'e2e-category',
            price,
            ...(variants
              ? {
                  variants: [
                    { name: 'Small', price },
                    { name: 'Large', price: price + 30 },
                  ],
                }
              : {}),
            ...(addons ? { addon_group_ids: [groupId] } : {}),
          },
        });
        expect(response.status()).toBe(201);
        products[kind] = (await response.json()).product;
        productIds.push(products[kind].id);
      }
      const orderResponse = await request.post(`${BASE}/api/orders`, {
        headers,
        data: { type: 'takeaway', items: [{ product_id: 'e2e-product', quantity: 1 }] },
      });
      expect(orderResponse.status()).toBe(201);
      const order = (await orderResponse.json()).order;
      const billResponse = await request.post(`${BASE}/api/bills/generate`, {
        headers,
        data: { order_id: order.id },
      });
      expect(billResponse.ok()).toBeTruthy();
      const invoiceSequence = String((await billResponse.json()).bill.bill_number)
        .split('-')
        .at(-1)!;
      expect(
        (
          await request.put(`${BASE}/api/settings/language`, { headers, data: { value: 'ar' } })
        ).ok(),
      ).toBeTruthy();

      await loginWithPassword(page, `cashier-${suffix}@flo.local`);
      await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
      const cart = page.getByTestId('cart-shell');
      const cartBefore = await cart.innerText();
      const editor = page.getByTestId('owner-order-operation-modal');
      const configuration = page.getByTestId('owner-order-product-configuration');
      const openEditor = async () => {
        await page.getByTestId('owner-order-edit-button').click();
        const pin = page.getByTestId('owner-pin-authorization-modal').locator('input');
        await pin.fill('4258');
        await pin.press('Enter');
        const invoice = page.getByTestId('owner-order-invoice-number');
        await invoice.fill(invoiceSequence);
        await invoice.press('Enter');
        await expect(page.getByTestId('secure-order-edit-quantity').first()).toBeVisible();
      };
      const productButton = async (kind: string) => {
        await page.getByTestId('secure-order-edit-product-search').fill(products[kind].name);
        return page
          .getByTestId('secure-order-edit-add-product')
          .filter({ hasText: products[kind].name });
      };
      const lineFor = (kind: string) =>
        page.getByTestId('secure-order-edit-line').filter({ hasText: products[kind].name });
      const assertFocusInside = async (dialog: Locator) => {
        await expect
          .poll(() => dialog.evaluate((element) => element.contains(document.activeElement)))
          .toBe(true);
      };
      await openEditor();
      await page.getByTestId('secure-order-edit-quantity').first().fill('3');
      await page.getByTestId('secure-order-edit-notes').first().fill('Keep this draft');

      const cancelledButton = await productButton('both');
      await cancelledButton.click();
      await expect(configuration).toBeVisible();
      await assertFocusInside(configuration);
      await page.keyboard.press('Shift+Tab');
      await assertFocusInside(configuration);
      expect(await editor.evaluate((element) => element.getAttribute('data-state'))).toBe('open');
      await configuration.getByRole('radio', { name: /Large/ }).click();
      await configuration
        .getByRole('button', { name: `زيادة كمية ${addonName}`, exact: true })
        .click();
      await page.keyboard.press('Escape');
      await expect(configuration).toBeHidden();
      await expect(cancelledButton).toBeFocused();
      await expect(page.getByTestId('secure-order-edit-line')).toHaveCount(1);
      await expect(page.getByTestId('secure-order-edit-quantity').first()).toHaveValue('3');
      await expect(page.getByTestId('secure-order-edit-notes').first()).toHaveValue(
        'Keep this draft',
      );

      await cancelledButton.click();
      await configuration.getByRole('button', { name: 'إغلاق', exact: true }).click();
      await expect(configuration).toBeHidden();
      await expect(cancelledButton).toBeFocused();
      await expect(page.getByTestId('secure-order-edit-line')).toHaveCount(1);

      for (const [kind, total] of [
        ['sizes', 140],
        ['addons', 64],
        ['both', 208],
      ] as const) {
        const button = await productButton(kind);
        await button.click();
        await expect(configuration).toBeVisible();
        await assertFocusInside(configuration);
        if (kind !== 'addons') {
          const large = configuration.getByRole('radio', { name: /Large/ });
          await large.click();
          await expect(large).toHaveAttribute('aria-checked', 'true');
          await configuration.getByRole('button', { name: '2', exact: true }).click();
        }
        if (kind !== 'sizes') {
          const increase = configuration.getByRole('button', {
            name: `زيادة كمية ${addonName}`,
            exact: true,
          });
          await increase.click();
          await increase.click();
        }
        await page.keyboard.press('Tab');
        await assertFocusInside(configuration);
        const bounds = await configuration.boundingBox();
        expect(bounds!.y).toBeGreaterThanOrEqual(0);
        expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(viewport.height);
        await configuration.locator('button[data-slot="button"]').click();
        await expect(configuration).toBeHidden();
        await expect(button).toBeFocused();
        await expect(lineFor(kind)).toContainText(new RegExp(`\\b${total}(?:[.,]00)?\\b`));
        if (kind !== 'addons') await expect(lineFor(kind)).toContainText('Large');
        if (kind !== 'sizes') await expect(lineFor(kind)).toContainText(`${addonName} ×2`);
      }
      await (await productButton('plain')).click();
      await expect(configuration).toBeHidden();
      await expect(lineFor('plain')).toContainText(/\b30(?:[.,]00)?\b/);
      await expect(page.getByTestId('secure-order-edit-line')).toHaveCount(5);
      expect(await cart.innerText()).toBe(cartBefore);
      await expect(page.getByTestId('secure-order-edit-notes').first()).toHaveValue(
        'Keep this draft',
      );

      const saved = page.waitForResponse(`**/api/orders/${order.id}/edit`);
      await page.getByTestId('secure-order-edit-save').click();
      await page
        .getByRole('dialog', { name: 'تأكيد تعديل الطلب' })
        .getByRole('button', { name: 'حفظ', exact: true })
        .click();
      expect((await saved).ok()).toBeTruthy();
      await expect(editor.getByRole('status')).toBeVisible();
      await page.keyboard.press('Escape');
      await openEditor();
      await expect(page.getByTestId('secure-order-edit-line')).toHaveCount(5);
      for (const kind of ['sizes', 'both']) await expect(lineFor(kind)).toContainText('Large');
      for (const kind of ['addons', 'both'])
        await expect(lineFor(kind)).toContainText(`${addonName} ×2`);
      await expect(page.getByTestId('secure-order-edit-notes').first()).toHaveValue(
        'Keep this draft',
      );
      await page.keyboard.press('Escape');

      await page.getByTestId('pos-product-card').filter({ hasText: products.both.name }).click();
      const normalConfiguration = page.locator('[data-tour="pos-addon-modal"]');
      await expect(normalConfiguration).toBeVisible();
      await normalConfiguration.getByRole('radio', { name: /Large/ }).click();
      await normalConfiguration
        .getByRole('button', { name: `زيادة كمية ${addonName}`, exact: true })
        .click();
      await normalConfiguration.locator('button[data-slot="button"]').click();
      await expect(normalConfiguration).toBeHidden();
      await expect(cart).toContainText(products.both.name);
      await expect(cart).toContainText(addonName);
      const persistedResponse = await request.get(`${BASE}/api/orders/${order.id}`, { headers });
      expect(persistedResponse.ok()).toBeTruthy();
      const persisted = (await persistedResponse.json()).order.items;
      for (const [kind, price, quantity] of [
        ['sizes', 70, 2],
        ['addons', 50, 1],
        ['both', 90, 2],
        ['plain', 30, 1],
      ] as const) {
        const item = persisted.find(
          (candidate: { product_id: string }) => candidate.product_id === products[kind].id,
        );
        expect(Number(item.unit_price)).toBe(price);
        expect(Number(item.quantity)).toBe(quantity);
      }
    } finally {
      for (const productId of productIds)
        expect(
          (await request.delete(`${BASE}/api/products/${productId}`, { headers })).ok(),
        ).toBeTruthy();
      if (groupId)
        expect(
          (await request.delete(`${BASE}/api/addon-groups/${groupId}`, { headers })).ok(),
        ).toBeTruthy();
      for (const id of staffIds)
        expect(
          (await request.post(`${BASE}/api/staff/${id}/deactivate`, { headers })).ok(),
        ).toBeTruthy();
      expect(
        (
          await request.put(`${BASE}/api/settings/language`, {
            headers,
            data: { value: originalLanguage },
          })
        ).ok(),
      ).toBeTruthy();
    }
  });
}
