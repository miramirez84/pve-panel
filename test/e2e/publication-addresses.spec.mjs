import {test,expect} from '@playwright/test';

test('administrator gets guest IP suggestions without implicit authorization or overwriting manual edits',async({page})=>{
  let addresses=[{address:'172.20.5.10',interface:'ens18'}],release=null,delay=false;
  const saves=[];
  await page.route('**/api/admin/vms',route=>route.fulfill({json:[{vmid:101,name:'Example VPS',userId:2},{vmid:102,name:'Second VPS',userId:2}]}));
  await page.route(/\/api\/admin\/vms\/(101|102)\/publications\/settings$/,async route=>{
    if(route.request().method()==='PUT'){saves.push(route.request().postDataJSON());return route.fulfill({json:{...saves.at(-1),available:true}});}
    await route.fulfill({json:{enabled:false,address:'',quota:5,available:true}});
  });
  await page.route(/\/api\/admin\/vms\/(101|102)\/publications\/addresses$/,async route=>{
    const snapshot=addresses;
    if(delay)await new Promise(resolve=>release=resolve);
    await route.fulfill({json:{addresses:snapshot,source:'guest-agent',reason:snapshot.length?null:'agent_unavailable'}});
  });
  await page.goto(process.env.E2E_ADMIN_URL);
  await page.locator('#login-form [name=email]').fill('admin@example.com');await page.locator('#login-form [name=password]').fill('correct-horse-battery');
  await page.locator('#login-form button[type=submit]').click();
  await page.getByRole('tab',{name:'Web publications',exact:true}).click();
  await page.locator('summary').filter({hasText:'VPS publication settings'}).click();
  const form=page.locator('#web-vm-settings'),ip=form.locator('[name=address]');
  await form.locator('[name=vmid]').selectOption('101');await expect(ip).toHaveValue('172.20.5.10');
  expect(saves).toHaveLength(0);await expect(form.locator('[name=enabled]')).not.toBeChecked();
  await form.locator('[name=enabled]').check();await form.getByRole('button',{name:'Save settings',exact:true}).click();
  await expect.poll(()=>saves.length).toBe(1);expect(saves[0]).toEqual({enabled:true,address:'172.20.5.10',quota:5});
  addresses=[{address:'172.20.5.10',interface:'ens18'},{address:'192.168.40.2',interface:'ens19'}];
  await form.locator('[data-detect-address]').click();await expect(form.locator('[data-address-choice] option')).toHaveCount(3);
  await form.locator('[data-address-choice]').selectOption('192.168.40.2');await expect(ip).toHaveValue('192.168.40.2');expect(saves).toHaveLength(1);
  delay=true;release=null;addresses=[{address:'10.100.2.10',interface:'ens18'}];
  await form.locator('[data-detect-address]').click();await expect.poll(()=>Boolean(release)).toBe(true);
  await ip.fill('10.100.4.10');release();await expect(form.locator('[data-detect-address]')).toBeEnabled();await expect(ip).toHaveValue('10.100.4.10');
  delay=false;addresses=[];await form.locator('[data-detect-address]').click();await expect(form.locator('[data-address-status]')).toContainText('enter the address manually');await expect(ip).toHaveValue('10.100.4.10');
  await form.locator('[name=enabled]').uncheck();await ip.fill('');await form.getByRole('button',{name:'Save settings',exact:true}).click();
  await expect.poll(()=>saves.length).toBe(2);expect(saves.at(-1).address).toBe('');expect(saves.at(-1).enabled).toBe(false);
  delay=true;release=null;addresses=[{address:'10.100.2.10',interface:'ens18'}];await form.locator('[data-detect-address]').click();await expect.poll(()=>Boolean(release)).toBe(true);
  const oldRelease=release;delay=false;addresses=[{address:'10.100.3.10',interface:'ens18'}];await form.locator('[name=vmid]').selectOption('102');await expect(ip).toHaveValue('10.100.3.10');
  oldRelease();await expect(ip).toHaveValue('10.100.3.10');expect(saves).toHaveLength(2);
});
