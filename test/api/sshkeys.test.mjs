import test from 'node:test';
import assert from 'node:assert/strict';
import { startStack } from '../support/stack.mjs';

const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIErDWNCSvROZJo53lnYWLkyhYhVY3Er56KUaElLzOF1J miguel@win10';

test('customer manages account keys and SSH access only for the configured VM user', async (t) => {
  const stack = await startStack();
  t.after(() => stack.stop());
  const customer = await stack.customerWith('owner@example.com');
  const stranger = await stack.customerWith('stranger@example.com');
  const admin = await stack.adminSession();

  // The assigned Linux VM is running and exposes QGA in this test.
  const vm = stack.mock.vms.get(102);
  vm.cfg.agent = '1';
  const assigned = await admin.put('/api/admin/vms/102', {
    userId: customer.userId, label: 'Customer server', sshUser: 'drodriguez',
  });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.json.sshUser, 'drodriguez');

  const disabledFirst = await customer.put('/api/vms/102/ssh-password', { disabled: true });
  assert.equal(disabledFirst.status, 409);

  const added = await customer.post('/api/account/ssh-keys', { name: 'Laptop', publicKey: PUBLIC_KEY });
  assert.equal(added.status, 201);
  assert.match(added.json.fingerprint, /^SHA256:/);
  const keyId = added.json.id;

  const duplicate = await customer.post('/api/account/ssh-keys', { name: 'Same key', publicKey: PUBLIC_KEY });
  assert.equal(duplicate.status, 409);
  const invalid = await customer.post('/api/account/ssh-keys', { name: 'Bad', publicKey: 'not a key at all' });
  assert.equal(invalid.status, 400);

  assert.equal((await stranger.get('/api/vms/102/ssh-access')).status, 404);
  assert.equal((await stranger.post(`/api/vms/102/ssh-keys/${keyId}`)).status, 404);

  const install = await customer.post(`/api/vms/102/ssh-keys/${keyId}`);
  assert.equal(install.status, 201);
  assert.deepEqual(vm.sshAccess.keys, [PUBLIC_KEY]);
  assert.equal(vm.sshAccess.user, 'drodriguez');

  const disable = await customer.put('/api/vms/102/ssh-password', { disabled: true });
  assert.equal(disable.status, 200);
  assert.equal(vm.sshAccess.passwordDisabled, true);
  assert.equal((await admin.put('/api/admin/vms/102', {
    userId: stranger.userId, sshUser: 'otheruser',
  })).status, 409, 'assignment cannot leave managed access behind');
  assert.equal((await admin.del('/api/admin/vms/102')).status, 409, 'unassign cannot leave managed access behind');

  const lastKey = await customer.del(`/api/vms/102/ssh-keys/${keyId}`);
  assert.equal(lastKey.status, 409, 'last key stays installed while password access is disabled');
  assert.equal((await customer.del(`/api/account/ssh-keys/${keyId}`)).status, 409);

  assert.equal((await customer.put('/api/vms/102/ssh-password', { disabled: false })).status, 200);
  assert.equal((await customer.del(`/api/vms/102/ssh-keys/${keyId}`)).status, 200);
  assert.deepEqual(vm.sshAccess.keys, []);
  assert.equal((await customer.del(`/api/account/ssh-keys/${keyId}`)).status, 204);
});

test('SSH management stays disabled until an admin configures a login user', async (t) => {
  const stack = await startStack();
  t.after(() => stack.stop());
  const customer = await stack.customerWith('owner2@example.com');
  const admin = await stack.adminSession();
  await admin.put('/api/admin/vms/102', { userId: customer.userId });

  const access = await customer.get('/api/vms/102/ssh-access');
  assert.equal(access.status, 200);
  assert.deepEqual(access.json, { enabled: false, user: null, passwordDisabled: false, installedKeyIds: [] });
});
