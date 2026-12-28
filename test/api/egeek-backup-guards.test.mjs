import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startStack, waitFor } from '../support/stack.mjs';

test('queued backups block unassign and reassignment without changing guest access', async t => {
 const stack=await startStack();let db;t.after(async()=>{db?.close();await stack.stop();});const admin=await stack.adminSession();
 const owner=await stack.customerWith('queued@example.com');const other=await stack.customerWith('other@example.com');
 assert.equal((await admin.put('/api/admin/vms/102',{userId:owner.userId})).status,200);
 db=new DatabaseSync(path.join(stack.dir,'panel.db'));
 db.prepare("INSERT INTO backup_jobs(vmid,user_id,action,kind,state) VALUES(?,?,'backup','manual','queued')").run(102,owner.userId);
 assert.equal((await admin.post('/api/admin/vms/102/unassign',{userId:owner.userId,sshUser:''})).status,409);
 assert.equal((await admin.put('/api/admin/vms/102',{userId:other.userId})).status,409);
 assert.equal(db.prepare('SELECT user_id FROM vms WHERE vmid=102').get().user_id,owner.userId);
 assert.equal(stack.mock.vms.get(102).revokeCalls,undefined);
});

test('restore rejects active publications and managed SSH history before queuing',async t=>{
 const stack=await startStack();let db;t.after(async()=>{db?.close();await stack.stop();});
 const admin=await stack.adminSession();const customer=await stack.customerWith('restore@example.com');
 assert.equal((await admin.put('/api/admin/vms/102',{userId:customer.userId})).status,200);
 assert.equal((await admin.put('/api/admin/settings/backups',{enabled:true,storage:'pbs',maxPerServer:3})).status,200);
 const result=await customer.post('/api/vms/102/backups');assert.equal(result.status,202,result.text);
 const done=await waitFor(async()=>{const r=await customer.get('/api/vms/102/backups');return r.json.job?.state==='done'?r.json:null;});
 const volid=done.backups.find(b=>b.kind==='manual').id;
 db=new DatabaseSync(path.join(stack.dir,'panel.db'));
 db.prepare("INSERT INTO web_publications(id,user_id,vmid,active_revision,active_vmid,state,token) VALUES('guard',?,102,1,102,'active','test')").run(customer.userId);
 let r=await customer.post('/api/vms/102/backups/restore',{id:volid,backupFirst:false});assert.equal(r.status,409,r.text);
 db.prepare("DELETE FROM web_publications WHERE id='guard'").run();
 db.prepare("UPDATE vms SET ssh_user='customer' WHERE vmid=102").run();
 r=await customer.post('/api/vms/102/backups/restore',{id:volid,backupFirst:false});assert.equal(r.status,409,r.text);assert.match(r.json.error,/SSH/);
 db.prepare('UPDATE vms SET ssh_user=NULL WHERE vmid=102').run();
 db.prepare("INSERT INTO audit_log(vmid,action) VALUES(102,'ssh_key_removed')").run();
 r=await customer.post('/api/vms/102/backups/restore',{id:volid,backupFirst:false});assert.equal(r.status,409,r.text);assert.match(r.json.error,/SSH/);
 db.prepare("DELETE FROM audit_log WHERE vmid=102 AND action='ssh_key_removed'").run();
 db.prepare("INSERT INTO audit_log(vmid,action) VALUES(102,'linux_terminal_revocation_requested')").run();
 r=await customer.post('/api/vms/102/backups/restore',{id:volid,backupFirst:false});
 assert.equal(r.status,409,r.text);
 assert.match(r.json.error,/historical Linux terminal access/);
 assert.equal(db.prepare("SELECT count(*) n FROM backup_jobs WHERE action='restore'").get().n,0);
});

test('snapshot rollback rejects historical terminal access while ordinary snapshots remain usable', async t => {
  const stack = await startStack();
  const db = new DatabaseSync(path.join(stack.dir, 'panel.db'));
  t.after(async () => { db.close(); await stack.stop(); });
  const admin = await stack.adminSession();
  const owner = await stack.customerWith('snapshot-owner@example.invalid');
  const other = await stack.customerWith('snapshot-other@example.invalid');
  const vmid = 101;
  const route = '/api/vms/101/snapshots';
  assert.equal((await admin.put('/api/admin/vms/101', { userId: owner.userId })).status, 200);
  assert.equal((await owner.post(route, { name: 'before_terminal' })).status, 200);
  await waitFor(async () => (await owner.get(route)).json.some(s => s.name === 'before_terminal'));
  const rollback = route + '/before_terminal/rollback';
  assert.equal((await owner.post(rollback)).status, 200);
  const before = db.prepare("SELECT count(*) n FROM tasks WHERE vmid=? AND action='snapshot_rollback'").get(vmid).n;
  assert.equal(before, 1);
  db.prepare("INSERT INTO audit_log(vmid,action) VALUES(?,'linux_terminal_revocation_requested')").run(vmid);
  assert.equal((await other.post(rollback)).status, 404);
  const denied = await owner.post(rollback);
  assert.equal(denied.status, 409, denied.text);
  assert.match(denied.json.error, /historical Linux terminal access/);
  assert.equal(db.prepare("SELECT count(*) n FROM tasks WHERE vmid=? AND action='snapshot_rollback'").get(vmid).n, before);
});
