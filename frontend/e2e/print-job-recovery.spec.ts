import { test, expect } from './helpers/printing-test';
import { E2E_BASE_URL as BASE } from './helpers/urls';
import { E2E_PASSWORD, setLanguage } from './helpers/test-auth';

type PrintProbe = Window & { __printDialogs?: number };

for (const status of ['failed', 'uncertain'] as const) {
  test(`print recovery ${status}: targeted action without browser dialogs`, async ({ page }) => {
    let jobs: unknown[] = [
      {
        id: 'fake-job',
        tenant_id: 'fake-store',
        order_number: 'TEST-RECOVERY',
        printer_name: 'Mock kitchen',
        printer_id: 'fake-printer',
        status,
        safe_to_retry: status === 'failed',
        detail: 'Mock transport outcome',
        updated_at: '2027-01-01 00:00:00',
      },
    ];
    const actions: Record<string, unknown>[] = [];
    await page.addInitScript(() => {
      (window as PrintProbe).__printDialogs = 0;
      window.open = (() => {
        const probe = window as PrintProbe;
        probe.__printDialogs = (probe.__printDialogs ?? 0) + 1;
        return null;
      }) as typeof window.open;
      window.print = () => {
        const probe = window as PrintProbe;
        probe.__printDialogs = (probe.__printDialogs ?? 0) + 1;
      };
    });
    await page.route('**/api/print-jobs', (route) => route.fulfill({ json: { jobs } }));
    await page.route('**/api/print-jobs/fake-job/retry', async (route) => {
      actions.push(route.request().postDataJSON());
      jobs = [];
      await route.fulfill({ json: { job: { id: 'retry-job', status: 'pending' } } });
    });
    await page.goto(`${BASE}/auth/login`);
    await page.locator('#email').fill('manager@flo.local');
    await page.locator('#password').fill(E2E_PASSWORD);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL('**/pos/**');
    await setLanguage(page, 'en');
    const card = page.getByTestId('print-job-notification').filter({ hasText: 'TEST-RECOVERY' });
    await expect(card).toBeVisible();
    const action = card.getByRole('button', {
      name: status === 'failed' ? 'Retry' : 'Confirmed reprint without drawer pulse',
      exact: true,
    });
    if (status === 'uncertain') {
      await expect(action).toBeDisabled();
      await card.getByRole('checkbox').check();
    }
    await action.click();
    await expect(card).toHaveCount(0);
    expect(actions).toHaveLength(1);
    expect(actions[0].confirmCheckedPaper).toBe(status === 'uncertain');
    expect(await page.evaluate(() => (window as PrintProbe).__printDialogs)).toBe(0);
  });
}
