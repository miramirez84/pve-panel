import { test } from 'node:test';
import assert from 'node:assert/strict';
import {privatePublicationAddress,candidatePrivateAddresses,destinationAuthorization,assertAuthorizedDestination} from '../../src/publication-destination.js';

const id='01234567-0123-4123-8123-012345678901';
const request=()=>({id,revision:3,address:'10.100.2.10',destinationAuthorization:destinationAuthorization({id,vmid:126,user_id:5,revision:3},{address:'10.100.2.10'})});

test('guest address suggestions filter unsafe addresses, loopback interfaces, duplicates and malformed results',()=>{
  const ip=address=>({'ip-address':address,'ip-address-type':'ipv4'});
  assert.deepEqual(candidatePrivateAddresses({result:[{name:'lo','ip-addresses':[ip('10.1.1.1')]},{name:'eth0','ip-addresses':[ip('10.100.2.10'),ip('51.161.7.119'),ip('127.0.0.1'),ip('169.254.169.254')]},{name:'eth1','ip-addresses':[ip('10.100.2.10'),ip('192.168.40.2'),{'ip-address':'::1','ip-address-type':'ipv6'}]},null]}),[{address:'10.100.2.10',interface:'eth0'},{address:'192.168.40.2',interface:'eth1'}]);
  assert.deepEqual(candidatePrivateAddresses(null),[]);assert.deepEqual(candidatePrivateAddresses({result:{}}),[]);
});

test('private literal destinations exclude public, metadata, loopback, names, IPv6 and protected infrastructure',()=>{
  for(const ip of ['10.100.2.10','10.10.10.99','172.16.0.10','172.31.255.10','192.168.1.20'])assert(privatePublicationAddress(ip),ip);
  for(const ip of ['127.0.0.1','169.254.169.254','51.161.7.119','100.64.0.1','172.32.0.1','::1','::ffff:10.0.0.1','localhost','10.0.0.1:80','010.0.0.1','0.0.0.0'])assert(!privatePublicationAddress(ip),ip);
  process.env.PUBLICATION_PROTECTED_ADDRESSES='10.10.10.10,10.10.10.27';
  try{assert(!privatePublicationAddress('10.10.10.10'));assert(!privatePublicationAddress('10.10.10.27'));}finally{delete process.env.PUBLICATION_PROTECTED_ADDRESSES;}
});

test('delegation binds address, publication, revision and a bounded lifetime',()=>{
  const good=request();assert.doesNotThrow(()=>assertAuthorizedDestination(good));
  for(const patch of [{address:'10.100.2.11'},{id:'different-id'},{revision:4}])assert.throws(()=>assertAuthorizedDestination({...good,...patch}),e=>e.statusCode===403);
  for(const patch of [{vmid:0},{ownerId:-1},{revision:4},{address:'127.0.0.1'},{expiresAt:Date.now()-1},{expiresAt:Date.now()+3600000},{issuedAt:Date.now()+60000},{extra:true}])assert.throws(()=>assertAuthorizedDestination({...good,destinationAuthorization:{...good.destinationAuthorization,...patch}}),e=>e.statusCode===403);
  process.env.CONNECTOR_HOST='10.100.2.10';try{assert.throws(()=>assertAuthorizedDestination(good),e=>e.statusCode===403);}finally{delete process.env.CONNECTOR_HOST;}
});

test('production rejects omitted authorization even for former pilot addresses',()=>{
  process.env.PUBLICATION_SUBNETS='10.100.2.10/32';process.env.PUBLICATION_DESTINATION_AUTH_REQUIRED='true';
  try{assert.throws(()=>assertAuthorizedDestination({id,revision:3,address:'10.100.2.10'}),e=>e.statusCode===403);assert.doesNotThrow(()=>assertAuthorizedDestination(request()));}
  finally{delete process.env.PUBLICATION_DESTINATION_AUTH_REQUIRED;delete process.env.PUBLICATION_SUBNETS;}
});
