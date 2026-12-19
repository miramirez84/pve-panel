import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStack } from '../support/stack.mjs';

let stack, admin, customer, other;
before(async()=>{
  stack=await startStack({env:{PUBLICATION_SUBNETS:'10.100.2.0/24',PUBLICATION_PROTECTED_ADDRESSES:'10.10.10.10',PUBLICATIONS_ENABLED:'false'}});
  admin=await stack.adminSession();customer=await stack.customerWith('web-owner@example.com');other=await stack.customerWith('web-other@example.com');
  assert.equal((await admin.put('/api/admin/vms/101',{userId:customer.userId})).status,200);
});
after(async()=>stack?.stop());
test('publication APIs require sessions and preserve separate administrative surface',async()=>{
  assert.equal((await stack.customer().get('/api/vms/101/publications')).status,401);
  assert.equal((await customer.get('/api/admin/publications')).status,404);
  assert.equal((await stack.admin().get('/api/admin/publications')).status,401);
  const wrongSurface=stack.admin();wrongSurface.cookies=new Map(customer.cookies);
  assert.equal((await wrongSurface.get('/api/admin/publications')).status,401);
  assert.equal((await admin.get('/api/admin/publications')).status,200);
});
test('only assigned customers see publications and no client can configure a destination',async()=>{
  assert.equal((await customer.get('/api/vms/101/publications')).status,200);
  assert.equal((await other.get('/api/vms/101/publications')).status,404);
  assert.equal((await other.post('/api/vms/101/publications',{address:'127.0.0.1'})).status,404);
  assert.equal((await customer.put('/api/admin/vms/101/publications/settings',{enabled:true,address:'10.100.2.10',quota:5})).status,404);
  assert.equal((await other.post('/api/publications/00000000-0000-4000-8000-000000000000/verify/property',{revision:1})).status,404);
});
test('administration validates private destinations and the global switch prevents premature publication',async()=>{
  assert.equal((await admin.put('/api/admin/vms/101/publications/settings',{enabled:true,address:'10.10.10.10',quota:5})).status,400);
  const settings=await admin.put('/api/admin/vms/101/publications/settings',{enabled:true,address:'10.100.2.10',quota:5});
  assert.equal(settings.status,200,settings.text);assert.equal(settings.json.available,false);
  const created=await customer.post('/api/vms/101/publications',{name:'App',description:'Example',kind:'platform',domain:'test',port:80,protocol:'http',access:'https'});
  assert.equal(created.status,409);assert.match(created.json.error,/not enabled/);
  assert.deepEqual((await admin.get('/api/admin/publications')).json,[]);
});

test('only administration can authorize a new private destination or save disabled settings without an address',async()=>{
  for(const body of [{enabled:false,address:'',quota:10},{enabled:false,address:'192.168.40.10',quota:10},{enabled:true,address:'172.20.5.10',quota:10}]){
    const result=await admin.put('/api/admin/vms/101/publications/settings',body);assert.equal(result.status,200,result.text);assert.equal(result.json.address,body.address);
    assert.equal((await customer.put('/api/admin/vms/101/publications/settings',body)).status,404);
  }
  for(const address of ['127.0.0.1','169.254.169.254','51.161.7.119','10.10.10.10'])assert.equal((await admin.put('/api/admin/vms/101/publications/settings',{enabled:true,address,quota:10})).status,400);
  const input={name:'App',description:'Example',kind:'platform',domain:'attempt',port:80,protocol:'http',access:'https'};
  for(const extra of [{address:'10.100.2.10'},{destinationAuthorization:{vmid:101,address:'10.100.2.10'}}])assert.equal((await customer.post('/api/vms/101/publications',{...input,...extra})).status,400);
});

test('address discovery is administrative, read-only and uses the selected guest agent',async()=>{
  const endpoint='/api/admin/vms/101/publications/addresses';
  assert.equal((await stack.admin().get(endpoint)).status,401);assert.equal((await customer.get(endpoint)).status,404);
  const before=(await admin.get('/api/admin/vms/101/publications/settings')).json;
  const vm=stack.mock.vms.get(101);vm.status='running';vm.interfaces=[{name:'ens18','ip-addresses':[
    {'ip-address-type':'ipv4','ip-address':'10.100.2.10'},{'ip-address-type':'ipv4','ip-address':'51.161.7.119'},
    {'ip-address-type':'ipv4','ip-address':'10.10.10.10'}]}];
  await admin.get('/api/admin/vms');
  const response=await admin.get(endpoint);assert.equal(response.status,200,response.text);
  assert.deepEqual(response.json.addresses,[{address:'10.100.2.10',interface:'ens18'}]);
  assert.deepEqual((await admin.get('/api/admin/vms/101/publications/settings')).json,before);
  delete vm.interfaces;assert.equal((await admin.get(endpoint)).json.reason,'agent_unavailable');
  vm.status='stopped';await admin.get('/api/admin/vms');assert.equal((await admin.get(endpoint)).json.reason,'not_running_qemu');
});
