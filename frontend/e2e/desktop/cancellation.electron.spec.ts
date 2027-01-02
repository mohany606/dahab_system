import { expect, test } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { createNativeElectronHarness } from './native-harness';

test('cashier cancels completed prepaid sales with a real shift and Owner authorization', async () => {
  const expire = process.env.FLO_TEST_CANCEL_EXPIRY === '1';
  test.setTimeout(expire ? 600_000 : 240_000);
  let h = await createNativeElectronHarness();
  const file = path.join(h.profileDir, 'flo.db');
  const db = new DatabaseSync(file);
  try {
    const p = h.page;
    const password = randomBytes(18).toString('hex') + 'Aa1!';
    const bcrypt = createRequire(__filename)('bcryptjs');
    db.prepare(
      "INSERT INTO users(id,name,email,password,role,is_active,terms_accepted_at,created_at,updated_at) SELECT 'cash','Cashier','cash@flo.local',?,'cashier',1,terms_accepted_at,created_at,updated_at FROM users WHERE role='owner'",
    ).run(bcrypt.hashSync(password, 4));
    db.exec(
      "INSERT INTO categories(id,name) VALUES('fruit','Fruit'); INSERT INTO products(id,category_id,name,price,is_active) VALUES('juice','fruit','Juice',100,1)",
    );
    await h.authenticateDashboard();
    db.prepare("UPDATE users SET pin_hash=? WHERE role='owner'").run(bcrypt.hashSync('4258', 4));
    const owner = await p.evaluate(() => localStorage.getItem('token'));
    const opened = await p.request.post(new URL('/api/cash-sessions/open', p.url()).href, {
      headers: { Authorization: 'Bearer ' + owner },
      data: { opening_float_cents: 0 },
    });
    expect(opened.ok(), await opened.text()).toBeTruthy();
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(
      new Date(),
    );
    db.exec(`INSERT INTO role_permission_overrides (role, permission_id, effect, updated_by)
      VALUES ('cashier', 'orders.status.update', 'deny', 'native-e2e-owner')`);
    const net = async () => {
      const response = await p.request.get(
        new URL('/api/reports/financial-summary?start_date=' + day + '&end_date=' + day, p.url())
          .href,
        { headers: { Authorization: 'Bearer ' + owner } },
      );
      expect(response.status()).toBe(200);
      return (await response.json()).financialSummary.netCollected;
    };
    await p.getByText('Juice', { exact: true }).waitFor();
    await p.evaluate(() => localStorage.clear());
    await p.goto(new URL('/auth/login/', p.url()).href, { waitUntil: 'domcontentloaded' });
    await p.getByTestId('signin-mode-password').click();
    await p.locator('#email').fill('cash@flo.local');
    await p.locator('#password').fill(password);
    await p.locator('button[type=submit]').click();
    await p.waitForURL((url) => url.pathname.replace(/\/+$/, '') === '/pos', { timeout: 30000 });
    const id = (s: string) => p.getByTestId(s);
    const click = (s: string) => p.getByText(s, { exact: true }).last().click();
    const statuses: number[] = [];
    p.on('response', (r) => {
      if (
        /\/owner-pin\/(authorize|lookup-invoice)$|\/orders\/\d+\/cancel(?:\/preview)?$/.test(
          new URL(r.url()).pathname,
        )
      )
        statuses.push(r.status());
    });
    const lookup = async (i: number) => {
      await id('owner-order-cancel-button').click();
      const pin = id('owner-pin-authorization-modal').locator('input');
      await pin.fill('4258');
      await pin.press('Enter');
      await id('owner-order-cancel-invoice').fill(String(i));
      await id('owner-order-cancel-invoice').press('Enter');
    };
    for (const i of [1, 2]) {
      await p
        .getByTestId('pos-order-type-tabs')
        .getByRole('button', { name: 'Dine in', exact: true })
        .click();
      await click('Juice');
      await click('Place Order');
      await click('Exact due');
      await p.getByRole('button', { name: /Confirm Payment/ }).click();
      await click('Done');
      expect(await net()).toBe(100);
      const invoice = db.prepare('SELECT payment_details,bill_number FROM bills WHERE id=?').get(i);
      if (i === 2) {
        const updated = await p.request.put(new URL('/api/settings/language', p.url()).href, {
          headers: { Authorization: 'Bearer ' + owner },
          data: { value: 'ar' },
        });
        expect(updated.ok()).toBeTruthy();
        await p.reload();
      }
      await lookup(i);
      await expect(id('owner-order-cancel-invoice-result')).toContainText('completed');
      await id('secure-order-cancel-preview-button').click();
      await id('secure-order-cancel-cash-returned').check();
      await p.getByLabel(/Cancellation reason|سبب الإلغاء/).fill('Duplicate sale');
      if (i === 2)
        await expect(id('secure-order-cancel-preview')).toContainText('إجمالي العكس المالي');
      if (expire && i === 2) {
        console.log('Waiting for real five-minute grant expiry');
        await p.waitForTimeout(301_000);
      }
      await id('secure-order-cancel-confirm').click();
      if (expire && i === 2) {
        const renewal = id('owner-pin-authorization-modal').locator('input');
        await renewal.fill('4258');
        await renewal.press('Enter');
      }
      await expect(
        p.getByText(/The order was cancelled successfully|تم إلغاء الطلب بنجاح/),
      ).toBeVisible();
      expect(statuses.splice(0)).toEqual(
        expire && i === 2 ? [200, 200, 200, 403, 200, 200] : [200, 200, 200, 200],
      );
      expect(await net()).toBe(0);
      expect(db.prepare('SELECT payment_details,bill_number FROM bills WHERE id=?').get(i)).toEqual(
        invoice,
      );
      await p.keyboard.press('Escape');
      console.log('Sale', i, 'completed, net 100 -> 0; authorize, lookup, preview, commit: 200');
    }
    await lookup(2);
    await expect(
      p.getByText(/Invoice already cancelled|تم إلغاء هذه الفاتورة بالفعل/),
    ).toBeVisible();
    const verify = () => {
      expect(
        db
          .prepare(
            "SELECT count(*) n FROM orders WHERE status='cancelled' AND cancellation_reason='Duplicate sale'",
          )
          .get()?.n,
      ).toBe(2);
      expect(
        db
          .prepare(
            "SELECT count(*) n FROM refunds WHERE amount_cents=10000 AND method='cash' AND created_by='cash' AND approved_by='native-e2e-owner'",
          )
          .get()?.n,
      ).toBe(2);
    };
    verify();
    h = await h.relaunch!();
    verify();
    console.log('Restart verified: two cancelled orders and two attributed reversals');
  } catch (error) {
    writeFileSync(
      test.info().outputPath('failure-body.txt'),
      await h.page.locator('body').innerText(),
    );
    throw error;
  } finally {
    db.close();
    await h.close();
  }
});
