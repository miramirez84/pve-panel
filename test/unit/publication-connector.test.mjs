import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConnector, probeApplication } from '../../connector/core.js';
import { CertificateJournal } from '../../connector/certificate-journal.js';
import { normalizePublication } from '../../src/publication-rules.js';
import { destinationAuthorization } from '../../src/publication-destination.js';

process.env.PUBLICATION_SUBNETS = '10.100.2.0/24';
process.env.PUBLICATION_DESTINATION_AUTH_REQUIRED = 'true';
const id = '01234567-0123-4123-8123-012345678901';
const input = (extra = {}) => ({ id, address:'10.100.2.10', revision:1, publicIp:'51.161.7.119',
  destinationAuthorization:destinationAuthorization({id,vmid:126,user_id:1001,revision:1},{address:'10.100.2.10'}),
  ...normalizePublication({name:'Example',description:'Test application',kind:'platform',domain:'example',port:8080,
    protocol:'http',access:'https',forceHttps:true,...extra}) });

test('reload races retry only route reads for HTTPS and Flexible HTTP',async()=>{
  for (const flexible of [false,true]) {
    let routeAttempts=0;
    const f=fixture({probe:async(spec)=>{
      if(spec.address==='127.0.0.1' && ++routeAttempts<3)throw Object.assign(new Error('reload'),{code:'ECONNRESET'});
      return {httpStatus:200};
    }});
    const spec=flexible?input({kind:'custom',domain:'example.com',access:'cf_flexible',forceHttps:false}):input();
    assert.equal((await f.connector.apply(spec)).online,true);
    assert.equal(routeAttempts,3);
    assert.equal(f.calls.filter(c=>c.path==='/nginx/proxy-hosts'&&c.method==='POST').length,1);
    assert.equal(f.rows.length,1);assert.equal(f.certs.length,1);
  }
});

test('persistent route failures stay errors without repeating NPM mutations',async()=>{
  let attempts=0;
  const f=fixture({probe:async(spec)=>{
    if(spec.address==='127.0.0.1'){attempts++;throw new Error('TLS verification failed');}
    return {httpStatus:200};
  }});
  await assert.rejects(f.connector.apply(input()),/NPM has not confirmed the approved revision/);
  assert.equal(attempts,4);assert.equal(f.rows.length,1);
  assert.equal(f.calls.filter(c=>c.path==='/nginx/proxy-hosts'&&c.method==='POST').length,1);
});
function fixture(options={}) {
  const rows=[]; const certs=[{id:7,owner_user_id:42,domain_names:['*.siteapps.net'],expires_on:'2099-01-01T00:00:00Z'}];
  const calls=[]; const probes=[]; let lost=false;
  const npm=async(path,method='GET',body)=>{
    calls.push({path,method,body});
    if(path==='/nginx/certificates') {
      if(method==='GET')return structuredClone(certs);
      if(Object.keys(body.meta||{}).some((key)=>key!=='dns_challenge'))throw new Error('NPM 2.16 rejects custom certificate metadata');
      if(options.lostBeforeCertificateInsert)throw new Error('request outcome unknown');
      const c={...body,id:8,owner_user_id:42,expires_on:'2099-01-01 00:00:00'};certs.push(c);
      if(options.lostCertificate&&!lost){lost=true;throw new Error('lost response');}return structuredClone(c);
    }
    if(path==='/nginx/proxy-hosts') {
      if(method==='GET')return structuredClone(rows);
      const row={...body,id:21,owner_user_id:42,enabled:true,meta:{...body.meta,nginx_online:!options.offline}};rows.push(row);
      if(options.lostResponse&&!lost){lost=true;throw new Error('lost response');}
      const result=structuredClone(row);if(options.staleCreationResult)delete result.meta.nginx_online;return result;
    }
    if(['/nginx/redirection-hosts','/nginx/dead-hosts'].includes(path))return [];
    const host=/^\/nginx\/proxy-hosts\/(\d+)(?:\/(enable|disable))?$/.exec(path);
    if(host){const row=rows.find((r)=>r.id===+host[1]);if(!row)return null;
      if(method==='DELETE'){rows.splice(rows.indexOf(row),1);return true;}
      if(host[2]){row.enabled=host[2]==='enable';return true;}
      if(method==='PUT')Object.assign(row,body,{meta:{...body.meta,nginx_online:true}});
      return structuredClone(row);
    }
    const cert=/^\/nginx\/certificates\/(\d+)$/.exec(path);
    if(cert){if(method==='DELETE'){const index=certs.findIndex((c)=>c.id===+cert[1]);if(index>=0)certs.splice(index,1);return true;}return structuredClone(certs.find((c)=>c.id===+cert[1])||null);}
    throw new Error('Unexpected NPM request '+path);
  };
  const connector=createConnector({npm,userId:42,platformCertificateId:7,httpPort:options.httpPort,httpsPort:options.httpsPort,
    journal:options.journal,
    wait:async()=>{},
    probe:async(spec)=>{probes.push(spec);if(options.probe)return options.probe(spec);return {httpStatus:403};},
    resolve4:async()=>['104.16.1.1'],getCloudflareRanges:async()=>'104.16.0.0/13'});
  return {connector,rows,certs,calls,probes,npm};
}
test('checks return HTTP reachability and perform no NPM mutations',async()=>{
  const f=fixture();assert.equal((await f.connector.check(input())).httpStatus,403);
  assert(f.calls.every((c)=>c.method==='GET'));
  await assert.rejects(f.connector.check({...input(),address:'127.0.0.1'}),e=>e.statusCode===403);
  await assert.rejects(f.connector.check({...input(),publicIp:'127.0.0.1'}),/routing/);
});

test('mTLS delegated destinations can be outside legacy subnets; mismatched grants fail before any NPM access',async()=>{
  const f=fixture(),spec={...input(),address:'172.20.5.10'};
  spec.destinationAuthorization=destinationAuthorization({id,vmid:128,user_id:1001,revision:1},{address:spec.address});
  assert.equal((await f.connector.check(spec)).httpStatus,403);
  assert.equal((await f.connector.apply(spec)).online,true);assert.equal(f.rows[0].forward_host,'172.20.5.10');
  const g=fixture();await assert.rejects(g.connector.check({...spec,address:'10.100.2.11'}),e=>e.statusCode===403);
  await assert.rejects(g.connector.apply({...spec,destinationAuthorization:undefined}),e=>e.statusCode===403);assert.equal(g.calls.length,0);
});

test('DNS-only checks do not probe the application and stage errors remain distinct',async()=>{
  const f=fixture();assert.deepEqual(await f.connector.check({...input(),stage:'dns'}),{dnsValid:true});assert.equal(f.probes.length,0);
  const g=fixture({probe:async()=>{throw new Error('unreachable');}});
  await assert.rejects(g.connector.check(input()),e=>e.stage==='app');
  await assert.rejects(f.connector.check({...input(),publicIp:'127.0.0.1'}),e=>e.stage==='dns');
  await assert.rejects(f.connector.check({...input(),stage:'unknown'}),e=>e.statusCode===400);
});
test('post-activation checks use configured host-mapped NPM listener ports',async()=>{
  const f=fixture({httpPort:8080,httpsPort:8443});await f.connector.apply(input());
  assert.equal(f.probes.at(-1).address,'127.0.0.1');assert.equal(f.probes.at(-1).port,8443);
  assert.equal(f.probes.at(-1).protocol,'https');assert.equal(f.probes.at(-1).domain,'example.siteapps.net');
  const g=fixture({httpPort:8080,httpsPort:8443});await g.connector.apply(input({kind:'custom',domain:'example.com',access:'http',forceHttps:false}));
  assert.equal(g.probes.at(-1).port,8080);assert.equal(g.probes.at(-1).protocol,'http');
});
test('invalid local NPM listener ports fail before contacting NPM',()=>{
  for(const port of [0,65536,NaN,1.5])assert.throws(()=>fixture({httpPort:port}),/listener ports/);
});
test('lost host creation response reconciles by owner and marker without duplicates',async()=>{
  const f=fixture({lostResponse:true});
  await assert.rejects(f.connector.apply(input()),/lost response/);
  assert.equal((await f.connector.apply(input())).online,true);
  assert.equal(f.calls.filter((c)=>c.method==='POST'&&c.path==='/nginx/proxy-hosts').length,1);
  assert.equal(f.rows.length,1);
});
test('lost certificate creation response reconciles the certificate before another ACME request',async()=>{
  const f=fixture({lostCertificate:true});const data=input({kind:'custom',domain:'example.com'});
  await assert.rejects(f.connector.apply(data),/lost response/);
  await f.connector.apply(data);
  assert.equal(f.calls.filter((c)=>c.method==='POST'&&c.path==='/nginx/certificates').length,1);
});
test('unmanaged domain collisions and foreign owners never get changed or deleted',async()=>{
  const f=fixture();f.rows.push({id:99,owner_user_id:1,domain_names:['example.siteapps.net'],enabled:true,meta:{}});
  await assert.rejects(f.connector.apply(input()),/outside/);
  assert.deepEqual(await f.connector.remove({id,retire:true}),{disabled:true,retired:true});
  assert.equal(f.rows[0].enabled,true);assert(!f.calls.some((c)=>c.method!=='GET'));
});
test('certificate creation remains recoverable after restarting the connector',async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'egeek-cert-journal-'));
  try {
    const file=path.join(directory,'state.json');const f=fixture({lostCertificate:true,journal:new CertificateJournal(file)});
    const data=input({kind:'custom',domain:'example.com'});
    await assert.rejects(f.connector.apply(data),/lost response/);
    const restarted=createConnector({npm:f.npm,userId:42,platformCertificateId:7,journal:new CertificateJournal(file),probe:async()=>({httpStatus:200})});
    assert.equal((await restarted.apply(data)).online,true);
    assert.equal(f.calls.filter((call)=>call.path==='/nginx/certificates'&&call.method==='POST').length,1);
    assert.equal(new CertificateJournal(file).records(id)[0].certificateId,8);
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
});
test('uncertain creation with no visible result never blindly repeats ACME or confirms withdrawal',async()=>{
  const f=fixture({lostBeforeCertificateInsert:true});const data=input({kind:'custom',domain:'example.com'});
  await assert.rejects(f.connector.apply(data),/outcome unknown/);
  await assert.rejects(f.connector.apply(data),/unconfirmed/);
  assert.equal(f.calls.filter((call)=>call.path==='/nginx/certificates'&&call.method==='POST').length,1);
  await assert.rejects(f.connector.remove({id,retire:true}),/unconfirmed/);
});
test('a pre-existing certificate outside the journal is neither adopted nor duplicated',async()=>{
  const f=fixture();f.certs.push({id:9,owner_user_id:42,provider:'letsencrypt',domain_names:['example.com'],expires_on:'2099-01-01T00:00:00Z'});
  await assert.rejects(f.connector.apply(input({kind:'custom',domain:'example.com'})),/outside this publication journal/);
  assert(!f.calls.some((call)=>call.path==='/nginx/certificates'&&call.method==='POST'));
});
test('changed owner of a managed resource cannot produce a false removal confirmation',async()=>{
  const f=fixture();await f.connector.apply(input());f.rows[0].owner_user_id=1;
  await assert.rejects(f.connector.remove({id,retire:false}),/ownership changed/);
  assert.equal(f.rows[0].enabled,true);
});
test('invalid or expired wildcard certificate cannot publish',async()=>{
  const f=fixture();f.certs[0].expires_on='invalid';await assert.rejects(f.connector.apply(input()),/expired/);
  f.certs[0].expires_on='2000-01-01 00:00:00';await assert.rejects(f.connector.apply(input()),/expired/);
  assert.equal(f.rows.length,0);
});
test('HTTPS upstream verification is generated by the connector and Flexible never forces HTTPS',async()=>{
  const f=fixture();await f.connector.apply(input({kind:'custom',domain:'example.com',includeWww:true,protocol:'https',access:'cf_flexible',forceHttps:false}));
  assert.equal(f.rows[0].certificate_id,0);assert.equal(f.rows[0].ssl_forced,false);
  assert.match(f.rows[0].advanced_config,/proxy_ssl_verify on/);assert.match(f.rows[0].advanced_config,/return 301 http:\/\/example.com/);
});
test('offline config is not success and new host is disabled',async()=>{
  const f=fixture({offline:true});await assert.rejects(f.connector.apply(input()),/not online/);
  assert.equal(f.rows[0].enabled,false);
});
test('offline state from a fresh GET overrides a stale creation response',async()=>{
  const f=fixture({offline:true,staleCreationResult:true});await assert.rejects(f.connector.apply(input()),/not online/);
  assert.equal(f.rows[0].enabled,false);
});
test('retry regenerates a desired host whose Nginx configuration is offline',async()=>{
  const f=fixture();await f.connector.apply(input());f.rows[0].meta.nginx_online=false;
  assert.equal((await f.connector.apply(input())).online,true);
  assert(f.calls.some((c)=>c.method==='PUT'));
});
test('disable and retirement are repeatable and preserve the shared wildcard certificate',async()=>{
  const f=fixture();await f.connector.apply(input());await f.connector.remove({id,retire:false});await f.connector.remove({id,retire:false});
  assert.equal(f.rows[0].enabled,false);await f.connector.remove({id,retire:true});await f.connector.remove({id,retire:true});
  assert.equal(f.rows.length,0);assert.equal(f.certs[0].id,7);
});
test('retirement deletes only certificates linked by this publication journal and confirms their absence',async()=>{
  const f=fixture();await f.connector.apply(input({kind:'custom',domain:'example.com'}));
  await f.connector.remove({id,retire:true});await f.connector.remove({id,retire:true});
  assert.deepEqual(f.certs.map((certificate)=>certificate.id),[7]);
  assert.equal(f.calls.filter((call)=>call.path==='/nginx/certificates/8'&&call.method==='DELETE').length,1);
  assert(!f.calls.some((call)=>call.path==='/nginx/certificates/7'&&call.method==='DELETE'));
});
test('probe does not follow redirects or expose application body',async()=>{
  let requests=0;const server=http.createServer((req,res)=>{requests++;res.writeHead(302,{location:'http://127.0.0.1:9/private','set-cookie':'private=secret'});res.end('<script>private</script>');});
  await new Promise((r)=>server.listen(0,'127.0.0.1',r));
  try { assert.deepEqual(await probeApplication({address:'127.0.0.1',port:server.address().port,domain:'example.com',protocol:'http'}),{httpStatus:302});assert.equal(requests,1); }
  finally { await new Promise((r)=>server.close(r)); }
});
