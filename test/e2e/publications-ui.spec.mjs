import { test, expect } from '@playwright/test';

// Exercise the shipped component against explicit API fixtures; no real DNS or NPM.
async function fixture(page,count=3){
  const stamp='2026-11-01T20:00:00Z';
  const publications=Array.from({length:count},(_,i)=>({
    id:`ui-example-${i}`,vmid:101,revision:1,state:'draft',active:null,activeRevision:null,
    spec:{name:`Example ${i+1}`,description:'Example application',kind:'custom',domain:`app${i+1}.example.com`,domains:[`app${i+1}.example.com`],includeWww:false,protocol:'http',port:18080,access:'cf_flexible',forceHttps:false},
    checks:{},verification:null,jobs:[],createdAt:stamp,error:null,
    dns:{name:`_egeek-verify.app${i+1}.example.com`,value:'example-not-a-real-token',address:'192.0.2.1'},
  }));
  let failRefresh=false,requests=0;
  await page.route('**/api/vms/101/publications',async route=>{
    requests++;
    if(failRefresh)return route.fulfill({status:503,json:{error:'Connector is temporarily unavailable'}});
    await route.fulfill({json:{settings:{enabled:true,available:true,quota:5,domain:'siteapps.net'},reserved:publications.length,targets:[{vmid:101,label:'Example VPS'}],publications}});
  });
  await page.route(/\/api\/publications\/ui-example-[^/?]+(?:\/.*)?$/,async route=>{
    const path=new URL(route.request().url()).pathname, p=publications.find(p=>path.includes(p.id));
    if(path.includes('/verify/')){
      const stage=path.split('/').at(-1);p.checks[stage]={status:'ok',checkedAt:stamp};
      if(stage==='app'){p.checks.app.httpStatus=403;p.state='ready';p.verification={checkedAt:new Date().toISOString(),httpStatus:403};}
      return route.fulfill({json:p});
    }
    if(path.endsWith('/submit')){p.state='pending';return route.fulfill({json:p});}
    await route.fulfill({json:{...p,history:[{revision:1,vmid:101,spec:p.spec,verification:p.verification}]}});
  });
  await page.goto(process.env.E2E_CUSTOMER_URL);
  await page.locator('#login-form [name=email]').fill('lena@example.com');
  await page.locator('#login-form [name=password]').fill('another-long-password');
  await page.locator('#login-form button[type=submit]').click();
  await page.locator('.server-row[data-vmid="101"]').click();
  await page.locator('[data-tab=publications]').click();
  await expect(page.locator('[data-publication]')).toHaveCount(count);
  return {publications,setFailure:value=>failRefresh=value,requests:()=>requests};
}

test('ownership steps, copy, administrative confirmation and details remain distinct',async({page,context},info)=>{
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  await fixture(page);
  await expect(page.locator('.quota')).toHaveText(/Publicaciones reservadas: 3\/5/);
  await expect(page.locator('.quota')).not.toContainText('siteapps.net');
  await page.locator('[data-publication]').first().locator('[data-action=validate]').first().click();
  await expect(page.locator('[data-check=dns]')).toBeDisabled();
  await expect(page.locator('[data-check=app]')).toBeDisabled();
  await page.locator('[name=dnsZone]').fill('example.com');
  await expect(page.locator('[data-short-name]')).toHaveText('_egeek-verify.app1');
  await page.locator('[data-copy-short]').click();
  expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe('_egeek-verify.app1');
  const notice=page.locator('#pub-modal .pub-modal-notice');
  await expect(notice).toBeVisible();await expect(notice).toHaveText('Copiado');
  await expect(notice).toHaveAttribute('role','status');
  await expect(page.locator('#toasts')).not.toContainText('Copiado');
  await expect(page.locator('[data-copy-short]')).toBeFocused();
  const bounds=await notice.boundingBox();expect(bounds.y+bounds.height).toBeLessThanOrEqual(page.viewportSize().height);
  await page.screenshot({path:info.outputPath('ownership-desktop.png'),fullPage:true});
  await page.locator('[data-check=property]').click();
  await expect(page.locator('[data-check=dns]')).toBeEnabled();
  await expect(page.locator('[data-check=app]')).toBeDisabled();
  await page.locator('[data-check=dns]').click();
  await expect(page.locator('[data-check=app]')).toBeEnabled();
  await page.locator('[data-check=app]').click();
  await expect(page.locator('#pub-modal')).toContainText('HTTP 403');
  await page.locator('[data-modal=submit]').click();
  await expect(page.locator('[data-modal=send]')).toBeDisabled();
  await page.locator('[data-submit-confirm]').check();await page.locator('[data-modal=send]').click();
  await expect(page.locator('[data-publication]').first()).toContainText('Pendiente de revisión administrativa');
  await expect(page.locator('[data-publication]').first()).not.toContainText('Activa');
  await page.locator('[data-publication]').first().locator('[data-action=details]').first().click();
  await page.locator('[data-tab=checks]').click();
  await expect(page.locator('#pub-modal')).toContainText('HTTP 403');
  await page.locator('[data-tab=activity]').click();
  await expect(page.locator('#pub-modal')).toContainText('Revisión 1');
  await page.keyboard.press('Escape');
  await expect(page.locator('#pub-modal')).not.toBeVisible();
});

for(const colorScheme of ['light','dark'])test(`primary hover preserves readable contrast in ${colorScheme}`,async({page},info)=>{
  await page.emulateMedia({colorScheme});await fixture(page,0);
  await page.locator('[data-new]').first().click();
  await page.locator('[name=name]').fill('Hover example');await page.locator('[name=description]').fill('Example application');
  const button=page.locator('[data-modal=next]');await button.hover();
  const contrast=await button.evaluate(el=>{
    const s=getComputedStyle(el),canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
    function luminance(color){ctx.clearRect(0,0,1,1);ctx.fillStyle=color;ctx.fillRect(0,0,1,1);const rgb=[...ctx.getImageData(0,0,1,1).data].slice(0,3).map(c=>{c/=255;return c<=.04045?c/12.92:((c+.055)/1.055)**2.4;});return rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722;}
    const a=luminance(s.color),b=luminance(s.backgroundColor);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
  });
  expect(contrast).toBeGreaterThanOrEqual(4.5);
  await page.screenshot({path:info.outputPath(`hover-${colorScheme}.png`)});
});

test('menu escapes a scrolling table; refresh preserves dirty wizard and reports errors',async({page},info)=>{
  const f=await fixture(page,5);
  await expect(page.locator('[data-new]')).toBeDisabled();
  const scroll=page.locator('.table-scroll');
  await scroll.evaluate(el=>{el.style.maxHeight='220px';el.scrollTop=el.scrollHeight;});
  const anchor=page.locator('[data-menu]').last();await anchor.click();
  const menu=page.locator('[data-publication-overlay] .menu:not([hidden])');
  await expect(menu).toBeVisible();
  expect(await menu.evaluate(el=>!el.closest('.table-scroll'))).toBe(true);
  const b=await menu.boundingBox();expect(b.y).toBeGreaterThanOrEqual(0);expect(b.y+b.height).toBeLessThanOrEqual(page.viewportSize().height);
  await page.screenshot({path:info.outputPath('table-menu-desktop.png')});
  await page.keyboard.press('End');await expect(menu.locator('button').last()).toBeFocused();
  await page.keyboard.press('Escape');await expect(anchor).toBeFocused();
  await anchor.click();await menu.locator('[data-action=edit]').click();
  await page.locator('[name=name]').fill('Unsaved example');
  const n=f.requests();
  await page.evaluate(()=>document.querySelector('[data-refresh]').click());
  await expect.poll(()=>f.requests()).toBeGreaterThan(n);
  await expect(page.locator('[name=name]')).toHaveValue('Unsaved example');
  await page.keyboard.press('Escape');await expect(page.locator('#pub-confirm')).toBeVisible();
  await page.locator('[data-confirm-cancel]').click();await expect(page.locator('[name=name]')).toHaveValue('Unsaved example');
  await page.keyboard.press('Escape');await page.locator('[data-confirm-ok]').click();
  f.setFailure(true);await page.locator('[data-refresh]').click();
  await expect(page.locator('#tab-body .notice.error')).toBeVisible();
  await expect(page.locator('[data-publication]')).toHaveCount(5);
  f.setFailure(false);await page.locator('[data-refresh]').first().click();
  await expect(page.locator('#tab-body .notice.error')).toHaveCount(0);
  await page.locator('.side-language select').selectOption('en');
  await page.locator('[data-tab=publications]').click();
  await expect(page.locator('#tab-body')).toContainText('Domains and websites');
  await expect(page.locator('.quota')).toContainText('Reserved publications');
  await page.locator('#logout').click();
  await expect(page.locator('[data-publication-overlay]')).toHaveCount(0);
});

test('mobile wizard uses configured domain and enforces Flexible HTTPS rules',async({page},info)=>{
  await page.setViewportSize({width:390,height:844});
  await fixture(page,0);
  await page.locator('[data-new]').first().click();
  await page.locator('[name=name]').fill('Mobile example');await page.locator('[name=description]').fill('Example application');
  await page.locator('[data-modal=next]').click();
  await expect(page.locator('[name=kind] option').first()).toHaveText('siteapps.net');
  await expect(page.locator('[name=includeWww]')).toHaveCount(0);
  await page.locator('[name=kind]').selectOption('custom');
  await expect(page.locator('[name=includeWww]')).toBeVisible();
  await page.locator('[name=domain]').fill('mobile.example.com');
  await page.locator('[data-modal=next]').click();
  await page.locator('[name=access]').selectOption('cf_flexible');
  await expect(page.locator('[name=forceHttps]')).toBeDisabled();await expect(page.locator('[name=forceHttps]')).not.toBeChecked();
  await page.locator('[name=protocol]').selectOption('https');
  await expect(page.locator('[data-internal-hint]')).toContainText('certificado');
  const box=await page.locator('#pub-modal').boundingBox();expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(390);expect(box.height).toBeLessThanOrEqual(844);
  await page.screenshot({path:info.outputPath('connection-mobile.png'),fullPage:true});
});
