import '../support/unit-env.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../../src/db.js';
import { createPublicationService, saveWebSettings, assertNoWebExposure } from '../../src/publications.js';
import { normalizePublication, allowedAddress, reviewMessage } from '../../src/publication-rules.js';
import { PublicationError } from '../../src/publication-rules.js';

process.env.PUBLICATION_SUBNETS = '10.100.2.0/24';
const customer = { account: { id: 1001 }, ip: '127.0.0.1' };
const other = { account: { id: 1002 }, ip: '127.0.0.1' };
const admin = { account: { id: 1000, is_admin: 1 }, ip: '127.0.0.1' };
const input = (extra = {}) => ({ name: 'Test app', description: 'Private web application', kind: 'platform',
  domain: 'test-app', includeWww: false, port: 18080, protocol: 'http', access: 'https', forceHttps: true, ...extra });
let service; let calls; let messages; let emailFailure; let activationFailure;
beforeEach(() => {
  for (const t of ['web_jobs','web_names','web_revisions','web_publications','web_vm_settings','vms','users']) db.exec(`DELETE FROM ${t}`);
  for (const [id,email,isAdmin] of [[1000,'admin@example.com',1],[1001,'customer@example.com',0],[1002,'other@example.com',0]]) {
    db.prepare('INSERT INTO users(id,email,password_hash,is_admin) VALUES(?,?,?,?)').run(id,email,'not-a-real-password',isAdmin);
  }
  db.prepare("INSERT INTO vms(vmid,user_id,type) VALUES(126,1001,'qemu')").run();
  saveWebSettings(126,{enabled:true,address:'10.100.2.10',quota:5});
  calls=[]; messages=[]; emailFailure=false; activationFailure=false;
  service=createPublicationService({available:()=>true,txt:async()=>[['wrong-token']],
    connector:async(path,data)=>{
      calls.push({path,data});
      if(path==='/v1/apply' && activationFailure) throw new Error('uncertain transport outcome');
      if(path==='/v1/check') return {httpStatus:401};
      if(path==='/v1/apply') return {online:true,revision:data.revision,id:21};
      return {disabled:true,retired:data.retire};
    },mail:async(m)=>{if(emailFailure)throw new Error('SMTP unavailable');messages.push(m);}});
});
function pending(extra={}) {
  return (async()=>{const p=service.create(customer,126,input(extra));await service.verify(customer,p.id);service.submit(customer,p.id);return p;})();
}
test('no NPM mutation or mail before requesting and no activation before approval',async()=>{
  const p=service.create(customer,126,input());assert.equal(p.state,'draft');assert.equal(calls.length,0);
  const checked=await service.verify(customer,p.id);assert.equal(checked.state,'ready');assert.equal(checked.verification.healthy,false);
  assert.equal(messages.length,0);service.submit(customer,p.id);await service.work();
  assert.equal(messages.length,1);assert.equal(messages[0].to,'admin@egeek.cloud');assert.match(messages[0].text,/localhost:3001\/\#publications\//);
  assert(!calls.some((c)=>c.path==='/v1/apply'));assert.equal(service.detail(customer,p.id).state,'pending');
  service.decide(admin,p.id,{revision:1,decision:'approve'});await service.work();
  const result=service.detail(customer,p.id);assert.equal(result.state,'active');assert.equal(result.activeRevision,1);
  for(const call of calls.filter(c=>['/v1/check','/v1/apply'].includes(c.path))){
    const grant=call.data.destinationAuthorization;assert.equal(grant.vmid,126);assert.equal(grant.ownerId,1001);assert.equal(grant.address,'10.100.2.10');assert.equal(grant.publicationId,p.id);assert.equal(grant.revision,1);
  }
  assert.throws(()=>assertNoWebExposure(126),/Deactivate/);
});

test('administrator authorizes new private addresses without per-customer environment edits, including disabled drafts',()=>{
  db.prepare("INSERT INTO vms(vmid,user_id,type) VALUES(128,1002,'qemu')").run();
  assert.equal(saveWebSettings(128,{enabled:false,address:'',quota:10}).enabled,false);
  assert.equal(saveWebSettings(128,{enabled:false,address:'192.168.40.10',quota:10}).address,'192.168.40.10');
  assert.equal(saveWebSettings(128,{enabled:true,address:'172.20.5.10',quota:10}).enabled,true);
  assert.throws(()=>saveWebSettings(128,{enabled:true,address:'',quota:10}),e=>e.statusCode===400);
  assert.throws(()=>saveWebSettings(128,{enabled:true,address:'51.161.7.119',quota:10}),e=>e.statusCode===400);
  assert.throws(()=>saveWebSettings(128,{enabled:true,address:'10.100.2.10',quota:10}),/another VPS/);
});

test('destination changes do not reuse pending or approved reviews',async()=>{
  const p=await pending();
  assert.throws(()=>saveWebSettings(126,{enabled:true,address:'172.20.5.10',quota:5}),/pending or approved/);
  service.decide(admin,p.id,{revision:1,decision:'approve'});
  assert.throws(()=>saveWebSettings(126,{enabled:true,address:'172.20.5.10',quota:5}),/pending or approved|Deactivate/);
});
test('customer ownership hides foreign VPS and publications',()=>{
  const p=service.create(customer,126,input());
  assert.throws(()=>service.list(other,126),(e)=>e.statusCode===404);
  assert.throws(()=>service.detail(other,p.id),(e)=>e.statusCode===404);
  assert.throws(()=>service.edit(other,p.id,input()),(e)=>e.statusCode===404);
  assert.throws(()=>service.action(other,p.id,'retire'),(e)=>e.statusCode===404);
  assert.throws(()=>service.decide(customer,p.id,{revision:1,decision:'approve'}),(e)=>e.statusCode===403);
  assert.throws(()=>service.detail(customer,p.id,true),(e)=>e.statusCode===403);
  assert.throws(()=>service.action(customer,p.id,'retire',true),(e)=>e.statusCode===403);
});
test('quota and unique names include drafts, disabled and pending publications',()=>{
  saveWebSettings(126,{enabled:true,address:'10.100.2.10',quota:1});
  service.create(customer,126,input());assert.throws(()=>service.create(customer,126,input({domain:'second'})),/quota/);
  saveWebSettings(126,{enabled:true,address:'10.100.2.10',quota:5});
  assert.throws(()=>service.create(customer,126,input()),/reserved/);
  assert.equal(service.list(customer,126).publications.length,1,'failed reservation rolled back');
});
test('unassignment and reassignment never inherit enabled destination settings',()=>{
  db.prepare('UPDATE vms SET user_id=1002 WHERE vmid=126').run();
  assert.equal(service.list(other,126).settings.enabled,false);
  saveWebSettings(126,{enabled:true,address:'10.100.2.10',quota:5});
  db.prepare('DELETE FROM vms WHERE vmid=126').run();
  db.prepare("INSERT INTO vms(vmid,user_id,type) VALUES(126,1001,'qemu')").run();
  assert.equal(service.list(customer,126).settings.enabled,false);
});
test('request must be checked and approval must name the current immutable revision',async()=>{
  const p=service.create(customer,126,input());assert.throws(()=>service.submit(customer,p.id),/Check/);
  await service.verify(customer,p.id);service.submit(customer,p.id);
  const next=service.edit(customer,p.id,input({port:3000}));assert.equal(next.revision,2);assert.equal(next.state,'draft');
  assert.throws(()=>service.decide(admin,p.id,{revision:1,decision:'approve'}),/outdated/);
  assert.throws(()=>service.decide(admin,p.id,{revision:2,decision:'approve'}),/awaiting/);
  await service.work();assert.equal(messages.length,0,'stale notification is not sent');
});
test('mail failure retains pending request and retry never approves or activates',async()=>{
  const p=await pending();emailFailure=true;await service.work();
  assert.equal(service.detail(customer,p.id).state,'pending');
  assert.equal(service.detail(customer,p.id).jobs[0].state,'error');
  emailFailure=false;service.action(admin,p.id,'resend',true);await service.work();
  assert.equal(messages.length,1);assert(!calls.some((c)=>c.path==='/v1/apply'));
});
test('rejection and requests for changes require reasons and do not expose apps',async()=>{
  const p=await pending();assert.throws(()=>service.decide(admin,p.id,{revision:1,decision:'reject'}),/reason/);
  service.decide(admin,p.id,{revision:1,decision:'changes',reason:'Explain this application'});await service.work();
  assert.equal(service.detail(customer,p.id).state,'changes_requested');assert(!calls.some((c)=>c.path==='/v1/apply'));
  await assert.rejects(service.verify(customer,p.id),/not editable/);
  const changed=service.edit(customer,p.id,input({description:'Corrected explanation'}));assert.equal(changed.revision,2);
  assert.equal(service.detail(admin,p.id,true).history[1].reviewed_by,1000);
});
test('an edit keeps the active version until a fresh administrative approval',async()=>{
  const p=await pending();await service.work();service.decide(admin,p.id,{revision:1,decision:'approve'});await service.work();
  const edited=service.edit(customer,p.id,input({port:8080}));assert.equal(edited.active.port,18080);assert.equal(edited.activeRevision,1);
  assert.equal(edited.approvedAt,null);assert.equal(edited.state,'draft');await service.work();
  assert.equal(calls.filter((c)=>c.path==='/v1/apply').length,1);
});
test('a lost persistent-job acknowledgement does not undo an already confirmed activation',async()=>{
  const p=await pending();await service.work();service.decide(admin,p.id,{revision:1,decision:'approve'});await service.work();
  db.prepare("UPDATE web_jobs SET state='pending' WHERE publication_id=? AND kind='activate'").run(p.id);
  await service.work();assert.equal(service.detail(customer,p.id).state,'active');
  assert.equal(calls.filter((c)=>c.path==='/v1/apply').length,1);
});
test('cross-VPS proposal keeps the active destination, reserves both quotas and requires fresh approval',async()=>{
  const p=await pending();await service.work();service.decide(admin,p.id,{revision:1,decision:'approve'});await service.work();
  db.prepare("INSERT INTO vms(vmid,user_id,type) VALUES(128,1001,'qemu')").run();
  saveWebSettings(128,{enabled:true,address:'10.100.2.11',quota:1});saveWebSettings(126,{enabled:true,address:'10.100.2.10',quota:1});
  const moved=service.edit(customer,p.id,input({vmid:128,port:8081}));
  assert.equal(moved.vmid,128);assert.equal(moved.activeVmid,126);assert.equal(moved.activeRevision,1);
  assert.equal(service.list(customer,126).publications[0].id,p.id);assert.equal(service.list(customer,128).publications[0].id,p.id);
  assert.equal(service.list(customer,126).reserved,1);assert.equal(service.list(customer,128).reserved,1);
  assert.throws(()=>service.create(customer,126,input({domain:'another-old'})),/quota/);
  assert.throws(()=>service.create(customer,128,input({domain:'another-new'})),/quota/);
  assert.throws(()=>assertNoWebExposure(126),/Deactivate/);assert.throws(()=>assertNoWebExposure(128),/Deactivate/);
  await service.verify(customer,p.id);service.submit(customer,p.id);await service.work();
  assert.equal(calls.filter((c)=>c.path==='/v1/apply').length,1);
  service.decide(admin,p.id,{revision:2,decision:'approve'});await service.work();
  const active=service.detail(customer,p.id);assert.equal(active.activeVmid,128);assert.equal(active.activeRevision,2);
  assert.equal(calls.filter((c)=>c.path==='/v1/apply').at(-1).data.address,'10.100.2.11');
  assert.equal(active.history[1].vmid,126);assert.equal(active.history[0].reviewSnapshot.vmid,128);
  assertNoWebExposure(126);assert.equal(service.list(customer,126).publications.length,0);
  service.create(customer,126,input({domain:'old-slot-released'}));
});
test('cross-VPS proposal rejects foreign, disabled and full destinations without changing the active request',()=>{
  const p=service.create(customer,126,input());
  db.prepare("INSERT INTO vms(vmid,user_id,type) VALUES(127,1002,'qemu'),(128,1001,'qemu')").run();
  saveWebSettings(127,{enabled:true,address:'10.100.2.12',quota:1});
  assert.throws(()=>service.edit(customer,p.id,input({vmid:127})),(e)=>e.statusCode===404);
  assert.throws(()=>service.edit(customer,p.id,input({vmid:128})),/not enabled/);
  saveWebSettings(128,{enabled:true,address:'10.100.2.11',quota:1});service.create(customer,128,input({domain:'full-target'}));
  assert.throws(()=>service.edit(customer,p.id,input({vmid:128})),/quota/);
  assert.equal(service.detail(customer,p.id).vmid,126);assert.equal(service.detail(customer,p.id).revision,1);
});
test('uncertain activation blocks reassignment and edits until retry or confirmed deactivation',async()=>{
  const p=await pending();await service.work();service.decide(admin,p.id,{revision:1,decision:'approve'});
  activationFailure=true;await service.work();assert.equal(service.detail(customer,p.id).state,'activation_error');
  assert.throws(()=>assertNoWebExposure(126),/Deactivate/);assert.throws(()=>service.edit(customer,p.id,input()),/uncertain/);
  activationFailure=false;service.action(customer,p.id,'retry');await service.work();assert.equal(service.detail(customer,p.id).state,'active');
  assert.equal(db.prepare('SELECT exposure_unknown FROM web_publications WHERE id=?').get(p.id).exposure_unknown,0);
  service.action(customer,p.id,'disable');await service.work();assertNoWebExposure(126);
  const next=service.action(customer,p.id,'reactivate');assert.equal(next.state,'draft');assert.equal(next.approvedAt,null);
});
test('withdrawal releases reservations only after confirmed removal',async()=>{
  const p=service.create(customer,126,input());service.action(customer,p.id,'retire');
  assert.throws(()=>service.create(customer,126,input()),/reserved/);await service.work();
  assert.equal(service.detail(customer,p.id).state,'retired');service.create(customer,126,input());
});
test('DNS TXT proof is mandatory for custom names, including grouped www',async()=>{
  const p=service.create(customer,126,input({kind:'custom',domain:'example.com',includeWww:true}));
  await assert.rejects(service.verify(customer,p.id),/TXT/);
  assert(!calls.length,'no probe before ownership proof');
  const token=p.dns.value;
  const verified=createPublicationService({available:()=>true,txt:async()=>[[token.slice(0,10),token.slice(10)]],connector:async()=>({httpStatus:200})});
  assert.equal((await verified.verify(customer,p.id)).state,'ready');
  assert.deepEqual(p.spec.domains,['example.com','www.example.com']);
});
test('inputs reject SSRF destinations, invalid ports, flexible force SSL and nested platform names',()=>{
  for (const patch of [{address:'127.0.0.1'},{port:0},{port:65536},{domain:'a.b'},{domain:'admin'},
    {kind:'custom',domain:'127.0.0.1'},{kind:'custom',domain:'x.example.com;return 200'},
    {access:'cf_flexible',forceHttps:true}]) assert.throws(()=>normalizePublication(input(patch)));
  assert.equal(allowedAddress('10.100.2.10'),true);assert.equal(allowedAddress('10.10.10.1'),false);
  assert.equal(allowedAddress('127.0.0.1'),false);
});
test('email escapes application input and contains no activation token or action',()=>{
  const m=reviewMessage({id:'test-id',revision:1,email:'customer@example.com',vmid:126,
    spec:normalizePublication(input({name:'<script>alert(1)</script>',description:'<img src=x onerror=alert(1)>'})),ip:'10.100.2.10',verification:{checkedAt:'2026-11-01',httpStatus:200},adminUrl:'http://localhost:3001'});
  assert(!m.html.includes('<script>'));assert(!m.html.includes('<img '));assert.match(m.html,/&lt;script&gt;/);
  assert(!m.text.includes('/approve'));assert(!m.text.includes('token='));
});

test('ownership, DNS and connectivity persist separately without publishing',async()=>{
  let token,failApp=true;
  const isolated=createPublicationService({available:()=>true,txt:async()=>[[token]],connector:async(path,data)=>{
    assert.equal(path,'/v1/check');
    if(data.stage==='dns')return {dnsValid:true};
    if(failApp){const error=new PublicationError(422,'Application unreachable or HTTPS certificate invalid');error.stage='app';throw error;}
    return {httpStatus:403};
  }});
  const p=isolated.create(customer,126,input({kind:'custom',domain:'stages.example.com'}));token=p.dns.value;
  let value=await isolated.verify(customer,p.id,'property',1);
  assert.equal(value.state,'draft');assert.equal(value.checks.property.status,'ok');assert.equal(value.checks.dns,undefined);
  value=await isolated.verify(customer,p.id,'dns',1);assert.equal(value.checks.dns.status,'ok');assert.equal(value.verification,null);
  await assert.rejects(isolated.verify(customer,p.id,'app',1),e=>e.statusCode===422);
  value=isolated.detail(customer,p.id);assert.equal(value.checks.property.status,'ok');assert.equal(value.checks.dns.status,'ok');assert.equal(value.checks.app.status,'issue');assert.equal(value.verification,null);
  failApp=false;value=await isolated.verify(customer,p.id,'app',1);assert.equal(value.state,'ready');assert.equal(value.checks.app.httpStatus,403);assert.equal(value.verification.healthy,false);
  assert.equal(value.approvedAt,null);assert.equal(db.prepare('SELECT COUNT(*) n FROM web_jobs').get().n,0);
  assert.throws(()=>isolated.detail(other,p.id),e=>e.statusCode===404);
});

test('failed rechecks invalidate a previous ready result and stale revision submissions',async()=>{
  const p=service.create(customer,126,input());await service.verify(customer,p.id);
  const failed=createPublicationService({available:()=>true,connector:async()=>{const e=new PublicationError(422,'DNS does not match the selected public access mode');e.stage='dns';throw e;}});
  await assert.rejects(failed.verify(customer,p.id));
  assert.equal(service.detail(customer,p.id).verification,null);assert.equal(service.detail(customer,p.id).state,'draft');assert.throws(()=>service.submit(customer,p.id));
  assert.throws(()=>service.edit(customer,p.id,{...input(),expectedRevision:99}),e=>e.statusCode===409);
  await assert.rejects(service.verify(customer,p.id,'dns',99),e=>e.statusCode===409);
  await service.verify(customer,p.id);assert.throws(()=>service.submit(customer,p.id,99),e=>e.statusCode===409);
});

test('transport failure preserves proven ownership without inventing a DNS failure',async()=>{
  let token;
  const isolated=createPublicationService({available:()=>true,txt:async()=>[[token]],connector:async()=>{throw new PublicationError(503,'Connector is temporarily unavailable');}});
  const p=isolated.create(customer,126,input({kind:'custom',domain:'transport.example.com'}));token=p.dns.value;
  await isolated.verify(customer,p.id,'property');
  await assert.rejects(isolated.verify(customer,p.id,'dns'),e=>e.statusCode===503);
  const value=isolated.detail(customer,p.id);
  assert.equal(value.checks.property.status,'ok');assert.equal(value.checks.dns,undefined);assert.equal(value.checks.app,undefined);assert.equal(value.state,'draft');
});

test('a late ownership check cannot write results into a newer proposal',async()=>{
  let release;const gate=new Promise(resolve=>release=resolve);let token;
  const slow=createPublicationService({available:()=>true,txt:async()=>{await gate;return [[token]];}});
  const p=slow.create(customer,126,input({kind:'custom',domain:'race.example.com'}));token=p.dns.value;
  const verification=slow.verify(customer,p.id,'property');
  await assert.rejects(slow.verify(customer,p.id,'property'),e=>e.statusCode===409);
  slow.edit(customer,p.id,{...input({kind:'custom',domain:'race.example.com'}),port:3000});release();
  await assert.rejects(verification,/changed/);const next=slow.detail(customer,p.id);assert.equal(next.revision,2);assert.equal(next.checks,null);
});

test('busy connector jobs wait persistently and finish without losing their approval',async()=>{
  let clock=0,busy=true;
  const queued=createPublicationService({available:()=>true,jobNow:()=>clock,mail:async()=>{},connector:async(path,data)=>{
    if(path==='/v1/check')return {httpStatus:200};
    if(busy)throw new PublicationError(503,'Connector is busy; retry after checking job status');
    return path==='/v1/apply'?{online:true,revision:data.revision}:{disabled:true,retired:data.retire};
  }});
  const p=queued.create(customer,126,input());await queued.verify(customer,p.id);queued.submit(customer,p.id);await queued.work();queued.decide(admin,p.id,{revision:1,decision:'approve'});
  await queued.work();let value=queued.detail(customer,p.id);assert.equal(value.state,'activating');assert.equal(value.error,null);assert(value.jobs.some(j=>j.nextAttemptAt===3000));
  await queued.work();assert.equal(queued.detail(customer,p.id).jobs.find(j=>j.kind==='activate').attempts,1);
  busy=false;clock=3000;await queued.work();assert.equal(queued.detail(customer,p.id).state,'active');
  queued.action(customer,p.id,'retire');busy=true;await queued.work();assert.equal(queued.detail(customer,p.id).state,'removing');
  clock=6000;busy=false;await queued.work();value=queued.detail(customer,p.id);assert.equal(value.state,'retired');assert.equal(value.approvedBy,admin.account.id);
});

test('busy retries are bounded and do not turn a persistent failure into success',async()=>{
  let clock=0;
  const queued=createPublicationService({available:()=>true,jobNow:()=>clock,mail:async()=>{},connector:async(path)=>{
    if(path==='/v1/check')return {httpStatus:200};throw new PublicationError(503,'Connector is busy; retry after checking job status');
  }});
  const p=queued.create(customer,126,input());await queued.verify(customer,p.id);queued.submit(customer,p.id);await queued.work();queued.decide(admin,p.id,{revision:1,decision:'approve'});
  for(let attempt=0;attempt<5;attempt++){await queued.work();clock+=100000;}
  const value=queued.detail(customer,p.id);assert.equal(value.state,'activation_error');assert.equal(value.activeRevision,null);assert.equal(value.jobs.find(j=>j.kind==='activate').attempts,5);
});
