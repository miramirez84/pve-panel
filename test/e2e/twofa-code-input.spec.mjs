import { test, expect } from '@playwright/test';

for (const portal of ['customer', 'admin']) {
for (const language of ['es', 'en']) {
  for (const stage of ['setup', 'verify']) {
    test(`${portal} 2FA ${stage} accepts exactly six digits in ${language}`, async ({ page }) => {
      await page.addInitScript((lang) => localStorage.setItem('pve-panel-language', lang), language);
      let verifiedCode;
      await page.route('**/api/auth/2fa/verify', async (route) => {
        verifiedCode = route.request().postDataJSON().code;
        await route.fulfill({ json: { email: 'test@example.com' } });
      });
      await page.goto(portal === 'admin' ? process.env.E2E_ADMIN_URL : process.env.E2E_CUSTOMER_URL);
      await page.evaluate(async (currentStage) => {
        const { setupWizard, signInSecondStep } = await import('/shared/twofa.js?v=20261031-1');
        const container = document.createElement('div');
        container.id = 'twofa-regression';
        document.body.append(container);
        if (currentStage === 'setup') {
          await setupWizard(container, {
            title: 'Test setup', email: 'test@example.com',
            begin: async () => ({ key: 'TEST-ONLY', qrSvg: '<svg></svg>' }),
            activate: async (code) => {
              window.submittedTestCode = code;
              return { recoveryCodes: ['test-only'] };
            },
            onDone: () => {},
          });
        } else {
          signInSecondStep(container, {
            stage: 'verify', email: 'test@example.com',
            onSignedIn: () => { window.testSignedIn = true; },
            onRestart: () => {},
          });
        }
      }, stage);
      const input = page.locator('#twofa-regression input[name=code]');
      for (const [value, valid] of [['', false], ['12345', false], ['1234567', false], ['12a456', false], ['123456', true], ['012345', true]]) {
        expect(await input.evaluate((el, code) => {
          el.value = code;
          return el.checkValidity();
        }, value)).toBe(valid);
      }
      await input.fill('012345');
      await page.locator('#twofa-regression .btn.primary').click();
      if (stage === 'setup') {
        await expect.poll(() => page.evaluate(() => window.submittedTestCode)).toBe('012345');
      } else {
        await expect.poll(() => verifiedCode).toBe('012345');
        await expect.poll(() => page.evaluate(() => window.testSignedIn)).toBe(true);
      }
    });
  }
}
}
