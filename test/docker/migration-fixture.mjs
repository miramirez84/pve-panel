// Disposable migration fixture. Only imports schema modules; no server or worker.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const appRoot=process.env.FIXTURE_APP_DIR || '/app';
const dataRoot=process.env.FIXTURE_DATA_DIR || '/app/data';
const {db}=await import(pathToFileURL(path.join(appRoot,'src/db.js')));
await import(pathToFileURL(path.join(appRoot,'src/publications.js')));
const expectedFile=path.join(dataRoot,'fixture-expected.json');
const checkpointFile=path.join(dataRoot,'fixture-upgraded.json');
const tables=['users','vms','ssh_keys','vm_ssh_keys','web_vm_settings','web_publications','web_revisions','web_names','web_jobs','audit_log'];
function snapshot(columns) {
  return JSON.parse(JSON.stringify(Object.fromEntries(tables.map(table=>{
    const names=columns?.[table]?.columns ?? db.prepare(`PRAGMA table_info(${table})`).all().map(c=>c.name);
    return [table,{columns:names,rows:db.prepare(`SELECT ${names.map(n=>'"'+n+'"').join(',')} FROM ${table} ORDER BY rowid`).all()}];
  }))));
}
try {
  const mode=process.argv[2];
  if(mode==='seed'){
    db.prepare("INSERT INTO users(id,email,password_hash) VALUES(101,'fixture@example.invalid','not-a-login-hash')").run();
    db.prepare("INSERT INTO vms(vmid,user_id,label,ssh_user,ssh_password_disabled) VALUES(65001,101,'synthetic fixture','fixture_login',1)").run();
    db.prepare("INSERT INTO ssh_keys(id,user_id,name,public_key,fingerprint) VALUES(301,101,'synthetic public fixture','not-an-installable-key','synthetic-public-fingerprint')").run();
    db.prepare('INSERT INTO vm_ssh_keys(vmid,key_id,user_id) VALUES(65001,301,101)').run();
    db.prepare("INSERT INTO web_vm_settings(vmid,enabled,address) VALUES(65001,0,'192.0.2.10')").run();
    db.prepare("INSERT INTO web_publications(id,user_id,vmid,state,token) VALUES('synthetic',101,65001,'draft','nonfunctional-test-placeholder')").run();
    db.prepare("INSERT INTO web_revisions(publication_id,revision,vmid,spec) VALUES('synthetic',1,65001,'{}')").run();
    db.prepare("INSERT INTO web_names(name,publication_id) VALUES('fixture.example.invalid','synthetic')").run();
    db.prepare("INSERT INTO web_jobs(publication_id,revision,kind,state) VALUES('synthetic',1,'notify','done')").run();
    db.prepare("INSERT INTO audit_log(user_id,vmid,action,created_at) VALUES(101,65001,'admin_vm_assign','2026-12-01 12:00:00')").run();
    fs.writeFileSync(expectedFile,JSON.stringify(snapshot()));
  }else{
    const before=JSON.parse(fs.readFileSync(expectedFile,'utf8'));
    assert.deepEqual(snapshot(before),before,'baseline columns and rows survive migration');
    assert.equal(db.prepare('SELECT assigned_at FROM vms WHERE vmid=65001').get().assigned_at,'2026-12-01T12:00:00Z');
    for(const table of ['backups','backup_jobs','backup_schedules','ct_templates']) assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),table);
    if(mode==='check-again') assert.deepEqual(snapshot(),JSON.parse(fs.readFileSync(checkpointFile,'utf8')),'second migration is idempotent');
    else fs.writeFileSync(checkpointFile,JSON.stringify(snapshot()));
  }
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  console.log(`Synthetic migration ${mode}: passed`);
}finally{db.close();}
