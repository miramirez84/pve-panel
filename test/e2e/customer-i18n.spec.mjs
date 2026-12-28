import { test, expect } from '@playwright/test';

const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIErDWNCSvROZJo53lnYWLkyhYhVY3Er56KUaElLzOF1J test@local';
const signIn = async (page, email = 'lena@example.com') => {
  await page.locator('#login-form [name=email]').fill(email);
  await page.locator('#login-form [name=password]').fill('another-long-password');
  await page.locator('#login-form button[type=submit]').click();
  await expect(page.locator('#app-view')).toBeVisible();
};

test('Spanish default translates login errors, preserves form fields and switches to English', async ({ page }) => {
  await page.goto(process.env.E2E_CUSTOMER_URL);
  await expect(page.locator('#login-form h1')).toHaveText('Ingresar');
  await page.locator('#login-form [name=email]').fill('lena@example.com');
  await page.locator('#login-form [name=password]').fill('incorrect-password');
  await page.locator('#login-form button[type=submit]').click();
  await expect(page.locator('#login-error')).toHaveText('El correo electrónico o la contraseña son incorrectos');
  await page.locator('.login-language select').selectOption('en');
  await expect(page.locator('#login-form h1')).toHaveText('Sign in');
  await signIn(page);
  await expect(page.locator('#detail h1')).toHaveText('Overview');
  await page.locator('.side-language select').selectOption('es');
  await expect(page.locator('#detail h1')).toHaveText('Resumen');
  await expect(page.locator('html')).toHaveAttribute('lang', 'es');
  await expect(page.locator('.server-row')).toContainText('Lena web');
  await page.locator('.server-row[data-vmid="101"]').click();
  await expect(page.locator('.overview-card').filter({ hasText: 'Configuración de hardware' })).toContainText('Sistema operativo');
  await page.locator('[data-tab="snapshots"]').click();
  await expect(page.locator('#tab-body')).toContainText('Crear instantánea');
});

test('translated account pages retain SSH key names and clear cached keys between accounts', async ({ page, playwright }) => {
  const admin = await playwright.request.newContext({ baseURL: process.env.E2E_ADMIN_URL });
  await admin.post('/api/auth/login', { data: {email: 'admin@example.com', password: 'correct-horse-battery'} });
  const other = 'i18n-other@example.com';
  const created = await admin.post('/api/admin/users', { data: {email: other, password: 'another-long-password'} });
  expect(created.status()).toBe(201);
  await admin.dispose();
  await page.goto(process.env.E2E_CUSTOMER_URL);
  await signIn(page);
  await page.locator('#nav-account').click();
  await expect(page.locator('#ssh-account')).toContainText('Claves SSH');
  const name = 'Overview <Office> {1}';
  await page.locator('#ssh-key-form [name=name]').fill(name);
  await page.locator('#ssh-key-form [name=publicKey]').fill(PUBLIC_KEY);
  await page.locator('#ssh-key-form button').click();
  await expect(page.locator('.ssh-key-row strong')).toHaveText(name);
  await page.locator('.side-language select').selectOption('en');
  await expect(page.locator('#detail h1')).toHaveText('Account');
  await expect(page.locator('.ssh-key-row strong')).toHaveText(name);
  await page.locator('#logout').click();
  await signIn(page, other);
  await page.locator('#nav-account').click();
  await expect(page.locator('#ssh-account')).toContainText('No SSH keys saved.');
  await expect(page.locator('.ssh-key-row')).toHaveCount(0);
  await page.locator('#logout').click();
  await signIn(page);
  await page.locator('#nav-account').click();
  await expect(page.locator('.ssh-key-row strong')).toHaveText(name);
});

test('admin shared security components remain English', async ({ page }) => {
  await page.goto(process.env.E2E_ADMIN_URL);
  await expect(page.locator('#login-form h1')).toHaveText('Administration');
  await expect(page.locator('[data-language-select]')).toHaveCount(0);
  await page.locator('#login-form [name=email]').fill('admin@example.com');
  await page.locator('#login-form [name=password]').fill('correct-horse-battery');
  await page.locator('#login-form button[type=submit]').click();
  await page.locator('[data-admin-tab="account"]').click();
  await expect(page.locator('#admin-2fa')).toContainText('Two-factor authentication');
  await expect(page.locator('#admin-passkeys')).toContainText('Add a passkey');
});
