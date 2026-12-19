import { test, expect } from '@playwright/test';

test('both login pages discover anonymous sessions without 401 or JavaScript errors', async ({ page }) => {
  const unauthorized = [];
  const errors = [];
  page.on('response', (response) => { if (response.status() === 401) unauthorized.push(response.url()); });
  page.on('pageerror', (error) => errors.push(error.message));
  for (const base of [process.env.E2E_CUSTOMER_URL, process.env.E2E_ADMIN_URL]) {
    const session = page.waitForResponse((r) => r.url().endsWith('/api/auth/session'));
    await page.goto(base);
    expect((await session).status()).toBe(200);
    await expect(page.locator('#login-form')).toBeVisible();
  }
  expect(unauthorized).toEqual([]);
  expect(errors).toEqual([]);
});

test('customer login and session restoration still work', async ({ page }) => {
  await page.goto(process.env.E2E_CUSTOMER_URL);
  await page.locator('#login-form [name=email]').fill('lena@example.com');
  await page.locator('#login-form [name=password]').fill('another-long-password');
  await page.locator('#login-form button[type=submit]').click();
  await expect(page.locator('#app-view')).toBeVisible();
  await page.reload();
  await expect(page.locator('#app-view')).toBeVisible();
  await expect(page.locator('.server-row')).toHaveCount(1);
});

test('browser executes nonce-stamped injection and the versioned Analytics script', async ({ page }) => {
  const cspErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error' && /Content Security Policy/i.test(message.text())) cspErrors.push(message.text());
  });
  const base = process.env.E2E_CUSTOMER_URL;
  await page.route(base + '/', async (route) => {
    const response = await route.fetch();
    const nonce = /'nonce-([^']+)'/.exec(response.headers()['content-security-policy'])[1];
    const extra = `<script nonce="${nonce}">document.body.dataset.cspProbe='ran';</script>`
      + '<script src="https://static.cloudflareinsights.com/beacon.min.js/test-version"></script>';
    await route.fulfill({ response, body: (await response.text()).replace('</body>', extra + '</body>') });
  });
  await page.route('https://static.cloudflareinsights.com/beacon.min.js/test-version', (route) => route.fulfill({
    contentType: 'application/javascript', body: "document.body.dataset.analyticsProbe='ran';",
  }));
  await page.goto(base);
  await expect(page.locator('body')).toHaveAttribute('data-csp-probe', 'ran');
  await expect(page.locator('body')).toHaveAttribute('data-analytics-probe', 'ran');
  await expect(page.locator('#login-form')).toBeVisible();
  expect(cspErrors).toEqual([]);
});
