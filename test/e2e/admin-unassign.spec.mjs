import { test, expect } from '@playwright/test';

async function open(page, outcome) {
  let assigned = true;
  const requests = [];
  await page.route('**/api/admin/vms', (route) => route.fulfill({ json: [{
    vmid: 122, name: 'Retired VPS', node: 'pve', type: 'qemu', status: outcome === 'missing' ? 'missing' : 'running', state: 'ready',
    userId: assigned ? 2 : null, owner: assigned ? 'lena@example.com' : null, sshUser: assigned ? 'customer' : null,
  }] }));
  await page.route('**/api/admin/vms/122/unassign', async (route) => {
    requests.push(route.request().postDataJSON());
    if (outcome === 'failure') return route.fulfill({ status: 502, json: { error: 'Assignment retained; inspect SSH cleanup' } });
    assigned = false;
    await route.fulfill({ json: { unassigned: true, externalKeysRemain: outcome === 'external' } });
  });
  await page.goto(process.env.E2E_ADMIN_URL);
  await page.locator('#login-form [name=email]').fill('admin@example.com');
  await page.locator('#login-form [name=password]').fill('correct-horse-battery');
  await page.locator('#login-form button[type=submit]').click();
  const row = page.locator('tr[data-vmid="122"]');
  await expect(row).toBeVisible();
  return { row, requests };
}

test('Unassign identifies customer and SSH user; cancelling keeps assignment', async ({ page }) => {
  const { row, requests } = await open(page, 'success');
  await row.getByRole('button', { name: 'Unassign', exact: true }).click();
  await expect(page.locator('#confirm')).toContainText('VM 122');
  await expect(page.locator('#confirm')).toContainText('lena@example.com');
  await expect(page.locator('#confirm')).toContainText('SSH user customer');
  await page.keyboard.press('Escape');
  await expect(row.locator('[data-owner]')).toHaveValue('2');
  expect(requests).toHaveLength(0);
});

test('Unassign success removes assignment, warns about external keys, retains VM', async ({ page }) => {
  const { row, requests } = await open(page, 'external');
  await row.getByRole('button', { name: 'Unassign', exact: true }).click();
  await page.locator('#confirm-ok').click();
  await expect(row.locator('[data-owner]')).toHaveValue('');
  await expect(row).toContainText('Retired VPS');
  expect(requests).toEqual([{ userId: 2, sshUser: 'customer' }]);
  const warning = page.locator('.toast.warn');
  await expect(warning).toContainText('VM 122 is now unassigned.');
  await expect(warning).toContainText('External SSH keys remain');
  await expect(warning).toHaveCSS('background-color', 'rgb(224, 155, 45)');
  await expect(page.locator('.toast.error')).toHaveCount(0);
});

test('empty customer selection uses the same confirmed flow and restores assignment on failure', async ({ page }) => {
  const { row, requests } = await open(page, 'failure');
  await row.locator('[data-owner]').selectOption('');
  await expect(page.locator('#confirm')).toBeVisible();
  await page.locator('#confirm-ok').click();
  await expect(page.getByText('Assignment retained; inspect SSH cleanup', { exact: false })).toBeVisible();
  await expect(row.locator('[data-owner]')).toHaveValue('2');
  expect(requests).toEqual([{ userId: 2, sshUser: 'customer' }]);
});

test('missing VM has a dedicated removal action with explicit confirmation', async ({ page }) => {
  const { row, requests } = await open(page, 'missing');
  await row.getByRole('button', { name: 'Remove from panel', exact: true }).click();
  await expect(page.locator('#confirm')).toContainText('No guest SSH cleanup is possible');
  await page.locator('#confirm-ok').click();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0]).toEqual({ userId: 2, sshUser: 'customer', missing: true });
});
