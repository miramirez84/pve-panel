import test from 'node:test';
import assert from 'node:assert/strict';
import { startStack, waitFor } from '../support/stack.mjs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIErDWNCSvROZJo53lnYWLkyhYhVY3Er56KUaElLzOF1J test';
async function fixture(t) {
  const stack = await startStack(); t.after(() => stack.stop());
  const customer = await stack.customerWith('retire@example.com');
  const admin = await stack.adminSession();
  const vm = stack.mock.vms.get(102); vm.cfg.agent = '1';
  assert.equal((await admin.put('/api/admin/vms/102', { userId: customer.userId, sshUser: 'customer' })).status, 200);
  const key = (await customer.post('/api/account/ssh-keys', { name: 'Laptop', publicKey: PUBLIC_KEY })).json.id;
  assert.equal((await customer.post(`/api/vms/102/ssh-keys/${key}`)).status, 201);
  return { stack, customer, admin, vm, key, expected: { userId: customer.userId, sshUser: 'customer' } };
}

test('admin retires managed access without customer login or enabling passwords; other VMs and account keys survive', async (t) => {
  const { stack, customer, admin, vm, key, expected } = await fixture(t);
  const other = stack.mock.vms.get(101); other.cfg.agent = '1'; other.status = 'running';
  assert.equal((await admin.put('/api/admin/vms/101', expected)).status, 200);
  assert.equal((await customer.post(`/api/vms/101/ssh-keys/${key}`)).status, 201);
  vm.externalKeys = true;
  assert.equal((await customer.put('/api/vms/102/ssh-password', { disabled: true })).status, 200);
  const response = await admin.post('/api/admin/vms/102/unassign', expected);
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(response.json, { unassigned: true, externalKeysRemain: true });
  assert.deepEqual(vm.sshAccess.keys, []);
  assert.equal(vm.sshAccess.passwordDisabled, true);
  assert.equal((await customer.get('/api/vms/102')).status, 404);
  assert.equal((await customer.post(`/api/vms/102/ssh-keys/${key}`)).status, 403);
  assert.deepEqual((await customer.get('/api/vms/101/ssh-access')).json.installedKeyIds, [key]);
  assert.equal((await customer.get('/api/account/ssh-keys')).json.length, 1);
  assert.equal(stack.mock.vms.has(102), true);
  assert.equal(vm.status, 'running');
});

test('unassign requires admin and the assignment explicitly confirmed by that admin', async (t) => {
  const { stack, customer, admin, vm, expected } = await fixture(t);
  assert.equal((await customer.post('/api/admin/vms/102/unassign', expected)).status, 404, 'admin routes are absent from the customer portal');
  const wrongSurface = stack.admin(); wrongSurface.cookies = new Map(customer.cookies);
  assert.equal((await wrongSurface.post('/api/admin/vms/102/unassign', expected)).status, 401);
  assert.equal((await stack.admin().post('/api/admin/vms/102/unassign', expected)).status, 401);
  assert.equal((await admin.post('/api/admin/vms/102/unassign', { ...expected, userId: expected.userId + 1 })).status, 409);
  assert.equal((await admin.post('/api/admin/vms/102/unassign', { ...expected, sshUser: 'other' })).status, 409);
  assert.equal((await admin.post('/api/admin/vms/102/unassign', {})).status, 400);
  assert.equal(vm.revokeCalls, undefined);
});

test('stopped VM, missing agent and guest cleanup failure keep assignment and managed key records', async (t) => {
  const { customer, admin, vm, key, expected } = await fixture(t);
  vm.status = 'stopped';
  assert.equal((await admin.post('/api/admin/vms/102/unassign', expected)).status, 409);
  assert.equal(vm.status, 'stopped');
  vm.status = 'running'; delete vm.cfg.agent;
  assert.equal((await admin.post('/api/admin/vms/102/unassign', expected)).status, 409);
  vm.cfg.agent = '1'; vm.revokeFailure = true;
  const result = await admin.post('/api/admin/vms/102/unassign', expected);
  assert.equal(result.status, 502, result.text);
  assert.deepEqual((await customer.get('/api/vms/102/ssh-access')).json.installedKeyIds, [key]);
  vm.revokeFailure = false;
  assert.equal((await admin.post('/api/admin/vms/102/unassign', expected)).status, 200);
});

test('retirement excludes simultaneous customer SSH edits, reassignment and duplicate unassignment', async (t) => {
  const { customer, admin, vm, key, expected } = await fixture(t);
  vm.revokeDelay = 350;
  const retiring = admin.post('/api/admin/vms/102/unassign', expected);
  await waitFor(() => vm.revokeCalls, { what: 'guest cleanup started' });
  assert.equal((await customer.post(`/api/vms/102/ssh-keys/${key}`)).status, 409);
  assert.equal((await customer.put('/api/vms/102/ssh-password', { disabled: false })).status, 409);
  assert.equal((await admin.put('/api/admin/vms/102', expected)).status, 409);
  assert.equal((await admin.del('/api/admin/vms/102')).status, 409);
  assert.equal((await admin.post('/api/admin/vms/102/unassign', expected)).status, 409);
  assert.equal((await retiring).status, 200);
  assert.equal(vm.revokeCalls, 1);
});

test('assignment without a configured SSH user can be removed without touching the guest', async (t) => {
  const stack = await startStack(); t.after(() => stack.stop());
  const customer = await stack.customerWith('plain@example.com'); const admin = await stack.adminSession();
  await admin.put('/api/admin/vms/101', { userId: customer.userId });
  assert.equal((await admin.post('/api/admin/vms/101/unassign', { userId: customer.userId, sshUser: '' })).status, 200);
  assert.equal(stack.mock.vms.get(101).status, 'stopped');
  assert.equal(stack.mock.vms.get(101).revokeCalls, undefined);
});

test('active web exposure blocks unassignment before any SSH change', async (t) => {
  const { stack, admin, vm, customer, expected } = await fixture(t);
  const db = new DatabaseSync(path.join(stack.dir, 'panel.db'));
  try {
    db.prepare("INSERT INTO web_publications (id,user_id,vmid,token,active_revision,state) VALUES ('guard',?,102,'test',1,'active')").run(customer.userId);
    const response = await admin.post('/api/admin/vms/102/unassign', expected);
    assert.equal(response.status, 409, response.text);
    assert.equal(vm.revokeCalls, undefined);
    assert.equal((await customer.get('/api/vms/102/ssh-access')).status, 200);
  } finally { db.close(); }
});

test('missing record removal checks fresh absence, confirmed ownership and preserves customer keys', async (t) => {
  const { stack, admin, customer, vm, expected } = await fixture(t);
  const body = { ...expected, missing: true };
  assert.equal((await admin.post('/api/admin/vms/102/unassign', body)).status, 409);
  assert.equal(vm.revokeCalls, undefined);
  stack.mock.vms.delete(102);
  stack.mock.cluster.resourcesFailure = true;
  assert.equal((await admin.post('/api/admin/vms/102/unassign', body)).status, 502);
  stack.mock.cluster.resourcesFailure = false;
  assert.equal((await admin.post('/api/admin/vms/102/unassign', { ...body, sshUser: 'wrong' })).status, 409);
  const result = await admin.post('/api/admin/vms/102/unassign', body);
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.missing, true);
  assert.equal(vm.revokeCalls, undefined);
  assert.equal((await customer.get('/api/account/ssh-keys')).json.length, 1);
  const db = new DatabaseSync(path.join(stack.dir, 'panel.db'));
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM vms WHERE vmid=102').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM vm_ssh_keys WHERE vmid=102').get().n, 0);
  } finally { db.close(); }
});

test('missing removal retains web exposure guard', async (t) => {
  const { stack, admin, customer, expected } = await fixture(t);
  stack.mock.vms.delete(102);
  const db = new DatabaseSync(path.join(stack.dir, 'panel.db'));
  try {
    db.prepare("INSERT INTO web_publications (id,user_id,vmid,token,active_revision,state) VALUES ('missing-guard',?,102,'test',1,'active')").run(customer.userId);
    assert.equal((await admin.post('/api/admin/vms/102/unassign', { ...expected, missing: true })).status, 409);
    assert.equal(db.prepare('SELECT count(*) AS n FROM vms WHERE vmid=102').get().n, 1);
  } finally { db.close(); }
});
