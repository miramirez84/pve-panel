import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, waitFor } from '../support/stack.mjs';

let stack, admin, owner, other, volid;
const vmid = 101;
const path = `/api/vms/${vmid}/backups`;
const recovery = `/api/admin/vms/${vmid}/restore-recovery`;
const bridge = '/sdn/zones/localnetwork/vmbr1';
const vlan = `${bridge}/42`;
const info = async () => (await owner.get(path)).json;
const finish = (id) => waitFor(async () => {
  const j = (await info()).job;
  return j?.id === id && ['done', 'failed'].includes(j.state) ? j : null;
}, { what: 'restore job to finish' });

before(async () => {
  stack = await startStack({ env: { CUSTOMER_NETWORKS: 'false', VPN_ENABLED: 'false', SETUP_CHECK_HOURS: '0' } });
  admin = await stack.adminSession();
  owner = await stack.customerWith('restore-owner@example.invalid');
  other = await stack.customerWith('restore-other@example.invalid');
  const vm = stack.mock.vms.get(vmid);
  vm.cfg.net0 = 'virtio=02:00:00:00:00:01,bridge=vmbr1,tag=42';
  vm.status = 'running';
  assert.equal((await admin.put(`/api/admin/vms/${vmid}`, { userId: owner.userId })).status, 200);
  assert.equal((await admin.put('/api/admin/settings/backups', { enabled: true, storage: 'pbs', maxPerServer: 5 })).status, 200);
  const backup = await owner.post(path);
  assert.equal(backup.status, 202, backup.text);
  const job = await finish(backup.json.id);
  assert.equal(job.state, 'done', job.error);
  volid = job.volid;
});
after(async () => { await stack?.stop(); });

test('archive network permission and exact VLAN are checked before any shutdown or backup', async () => {
  const vm = stack.mock.vms.get(vmid);
  stack.mock.perms['/sdn'] = ['SDN.Audit'];
  const setup = await admin.post('/api/admin/setup-check/run');
  assert.equal(setup.status, 200, setup.text);
  assert.equal(setup.json.result.checks.find(check => check.id === 'bak:network:' + vlan)?.status, 'error');
  vm.cfg.net0 = 'virtio=02:00:00:00:00:01,bridge=vmbr0';
  const before = (await info()).backups.length;
  const r = await owner.post(`${path}/restore`, { id: volid, backupFirst: true });
  assert.equal(r.status, 409, r.text);
  assert.match(r.json.error, /SDN.Use on \/sdn\/zones\/localnetwork\/vmbr1\/42/);
  assert.equal(vm.status, 'running');
  assert.equal((await info()).backups.length, before);
  assert.equal((await owner.get('/api/vms')).json[0].state, 'ready');
  stack.mock.perms[vlan] = ['SDN.Use'];
  const archive = stack.mock.backups.get(volid);
  archive.cfg.net0 += ',trunks=43-44;47';
  stack.mock.perms[bridge + '/43'] = ['SDN.Use'];
  stack.mock.perms[bridge + '/44'] = ['SDN.Use'];
  const trunk = await owner.post(path + '/restore', { id: volid, backupFirst: false });
  assert.equal(trunk.status, 409, trunk.text);
  assert.match(trunk.json.error, /vmbr1\/47/);
  stack.mock.perms[bridge + '/47'] = ['SDN.Use'];
  vm.cfg.net0 = 'virtio=02:00:00:00:00:01,bridge=vmbr1,tag=42';
});

test('an incomplete storage listing never forgets the recorded backup owner', async () => {
  const record = stack.mock.backups.get(volid);
  stack.mock.backups.delete(volid);
  try {
    assert.deepEqual((await info()).backups, []);
  } finally { stack.mock.backups.set(volid, record); }
  const result = (await info()).backups.find(b => b.id === volid);
  assert.equal(result.kind, 'manual');
  assert.equal(result.deletable, true);
  stack.mock.perms['/storage'] = ['Datastore.Audit'];
  const denied = await owner.post(path + '/restore', { id: volid, backupFirst: false });
  assert.equal(denied.status, 409, denied.text);
  assert.ok(denied.json.error.includes('Datastore.AllocateSpace on /storage/pbs'));
  assert.equal(stack.mock.vms.get(vmid).status, 'running');
  stack.mock.perms['/storage'] = ['Datastore.Audit','Datastore.AllocateSpace'];
});

test('restore progress remains readable only to owner and failed recovery is explicitly administrative', async () => {
  const vm = stack.mock.vms.get(vmid);
  vm.restoreFailure = true;
  const r = await owner.post(`${path}/restore`, { id: volid, backupFirst: false });
  assert.equal(r.status, 202, r.text);
  const progress = await owner.get(path);
  assert.equal(progress.status, 200, progress.text);
  assert.equal(progress.json.readOnly, true);
  assert.equal(progress.json.job.id, r.json.id);
  assert.equal((await other.get(path)).status, 404);
  assert.equal((await owner.post(path)).status, 409);
  const body = { jobId: r.json.id, userId: owner.userId, confirmed: true };
  assert.equal((await admin.post(recovery, body)).status, 409);
  const failed = await finish(r.json.id);
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /simulated restore failure/);
  assert.equal((await owner.get('/api/vms')).json[0].restoreJob.state, 'failed');
  assert.equal((await owner.post(recovery, body)).status, 404);
  assert.equal((await admin.post(recovery, { ...body, jobId: 999 })).status, 409);
  assert.equal((await admin.post(recovery, { ...body, confirmed: false })).status, 400);
  vm.cfg.lock = 'backup';
  assert.equal((await admin.post(recovery, body)).status, 409);
  delete vm.cfg.lock;
  assert.equal((await admin.put(`/api/admin/vms/${vmid}`, { userId: other.userId })).status, 409);
  const done = await admin.post(recovery, body);
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.job.state, 'failed');
  assert.equal(vm.status, 'stopped');
  assert.equal((await owner.get('/api/vms')).json[0].state, 'ready');
  assert.equal((await info()).job.state, 'failed');
  assert.equal((await admin.post(recovery, body)).status, 409);
  assert.ok((await admin.get('/api/admin/audit?limit=30')).json.some(row => row.action === 'admin_restore_recovered'));
  vm.restoreFailure = false;
  const retry = await owner.post(`${path}/restore`, { id: volid, backupFirst: false, start: true });
  assert.equal(retry.status, 202, retry.text);
  assert.equal((await finish(retry.json.id)).state, 'done');
  assert.equal(vm.status, 'running');
});
