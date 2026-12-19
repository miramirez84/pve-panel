import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CertificateJournal } from '../../connector/certificate-journal.js';

test('creation intent, baseline and acknowledgement survive a restart without carrying secrets',()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'egeek-journal-'));
  try{
    const file=path.join(directory,'certificates.json');const original=new CertificateJournal(file);
    original.begin('publication-a',['example.com','www.example.com'],[1,2]);
    const restarted=new CertificateJournal(file);assert.equal(restarted.records('publication-a')[0].certificateId,null);
    assert.deepEqual(restarted.records('publication-a')[0].baselineIds,[1,2]);
    restarted.acknowledge('publication-a',['www.example.com','example.com'],3);
    const saved=new CertificateJournal(file);assert.equal(saved.records('publication-a')[0].certificateId,3);
    const copy=saved.records('publication-a');copy[0].certificateId=99;
    assert.equal(saved.records('publication-a')[0].certificateId,3);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file,'utf8')).entries[0]).sort(),['baselineIds','certificateId','domains','publicationId']);
    saved.forget('publication-a',['example.com','www.example.com']);assert.deepEqual(new CertificateJournal(file).records('publication-a'),[]);
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
});
test('the same certificate cannot be attached to two publications or silently replaced',()=>{
  const journal=new CertificateJournal();journal.begin('publication-a',['a.example.com'],[]);journal.acknowledge('publication-a',['a.example.com'],7);
  journal.begin('publication-b',['b.example.com'],[7]);
  assert.throws(()=>journal.acknowledge('publication-b',['b.example.com'],7),/Conflicting/);
  assert.throws(()=>journal.acknowledge('publication-a',['a.example.com'],8),/Conflicting/);
  assert.throws(()=>journal.begin('publication-a',['a.example.com'],[]),/already exists/);
});
test('an unknown on-disk journal version fails closed',()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'egeek-journal-'));
  try{const file=path.join(directory,'state.json');for(const data of [{version:99,entries:[]},{version:1,entries:[{publicationId:'missing-fields'}]}]){fs.writeFileSync(file,JSON.stringify(data),{mode:0o600});assert.throws(()=>new CertificateJournal(file),/Invalid/);}}
  finally{fs.rmSync(directory,{recursive:true,force:true});}
});
