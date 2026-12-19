import {test} from 'node:test';
import assert from 'node:assert/strict';
import {publicationLink} from '../support/publication-link.mjs';
import {connectorRequest} from '../../src/publication-connector.js';

test('mTLS transport preserves validation stages and retryable busy without turning them into 502',async()=>{
  const link=await publicationLink();
  const before=Object.fromEntries(Object.keys(link.env).map(k=>[k,process.env[k]]));Object.assign(process.env,link.env);
  try{
    link.setCheckError({status:422,message:'DNS does not match the selected public access mode',stage:'dns'});
    await assert.rejects(connectorRequest('/v1/check',{}),e=>e.statusCode===422&&e.stage==='dns');
    link.setCheckError({status:422,message:'Application unreachable or HTTPS certificate invalid',stage:'app'});
    await assert.rejects(connectorRequest('/v1/check',{}),e=>e.statusCode===422&&e.stage==='app');
    link.setCheckError({status:503,message:'Connector is busy; retry after checking job status'});
    await assert.rejects(connectorRequest('/v1/check',{}),e=>e.statusCode===503);
    link.setCheckError({status:401,message:'NPM authentication failed',stage:'untrusted'});
    await assert.rejects(connectorRequest('/v1/check',{}),e=>e.statusCode===502&&e.stage===undefined);
  }finally{for(const[k,v]of Object.entries(before)){if(v===undefined)delete process.env[k];else process.env[k]=v;}await link.close();}
});
