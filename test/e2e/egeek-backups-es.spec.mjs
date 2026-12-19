import {test,expect} from '@playwright/test';
test('backups default to Spanish',async({page})=>{
 await page.request.post(`${process.env.E2E_ADMIN_URL}/api/auth/login`,{data:{email:'admin@example.com',password:'correct-horse-battery'}});
 expect((await page.request.put(`${process.env.E2E_ADMIN_URL}/api/admin/settings/backups`,{data:{enabled:true,storage:'pbs',maxPerServer:3}})).status()).toBe(200);
 await page.goto(process.env.E2E_CUSTOMER_URL);
 await page.locator('#login-form [name=email]').fill('lena@example.com');
 await page.locator('#login-form [name=password]').fill('another-long-password');
 await page.locator('#login-form button[type=submit]').click();
 await page.locator('.server-row[data-vmid="101"]').click();
 await page.locator('[data-tab=backups]').click();
 await expect(page.locator('.backups h2')).toHaveText('Respaldos');
 await expect(page.locator('[data-backup-now]')).toContainText('Respaldar ahora');
 await expect(page.locator('#backup-schedule')).toContainText('Respaldos automáticos');
 await expect(page.locator('#backup-schedule option[value=daily]')).toHaveText('Cada día');
});
