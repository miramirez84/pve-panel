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
  assert.deepEqual(access.json, { enabled: false, user: null, passwordDisabled: false, installedKeyIds: [], publicEndpoint: null });
});

test('public SSH endpoint is optional, admin-managed and cleared when the SSH assignment changes', async (t) => {
  const stack = await startStack();
  t.after(() => stack.stop());
  const customer = await stack.customerWith('public-ssh-owner@example.com');
  const stranger = await stack.customerWith('public-ssh-other@example.com');
  const admin = await stack.adminSession();
  const assignment = { userId: customer.userId, sshUser: 'customer' };
  const endpointPath = '/api/admin/vms/102/public-ssh';
  const accessPath = '/api/vms/102/ssh-access';
  const settings = { ...assignment, host: 'ssh.example.net', port: 22046 };
  assert.equal((await admin.put('/api/admin/vms/102', assignment)).status, 200);
  assert.equal((await customer.get(accessPath)).json.publicEndpoint, null);
  assert.notEqual((await customer.put(endpointPath, settings)).status, 200);
  assert.equal((await admin.put(endpointPath, { ...settings, userId: stranger.userId })).status, 409);
  assert.equal((await admin.put(endpointPath, { ...settings, sshUser: 'stale' })).status, 409);
  for (const invalid of [{ host: '-oProxyCommand' }, { host: 'ssh.example.net; echo test' },
    { host: 'ssh://ssh.example.net' }, { host: 'ssh.example.net:22' }, { port: null },
    { port: 0 }, { port: 65536 }, { port: 22.5 }]) {
    assert.equal((await admin.put(endpointPath, { ...settings, ...invalid })).status, 400);
  }
  assert.equal((await admin.put(endpointPath, settings)).status, 200);
  assert.deepEqual((await customer.get(accessPath)).json.publicEndpoint, { host: settings.host, port: settings.port });
  assert.equal((await stranger.get(accessPath)).status, 404);
  const listed = (await admin.get('/api/admin/vms')).json.find((vm) => vm.vmid === 102);
  assert.equal(listed.sshPublicHost, settings.host);
  assert.equal(listed.sshPublicPort, settings.port);
  assert.equal((await admin.put('/api/admin/vms/102', { ...assignment, label: 'Renamed' })).json.sshPublicPort, settings.port);
  assert.equal((await admin.put(endpointPath, { ...settings, host: '2001:db8::1' })).status, 200);
  assert.equal((await customer.get(accessPath)).json.publicEndpoint.host, '2001:db8::1');
  assert.equal((await admin.put(endpointPath, { ...assignment, host: null, port: null })).status, 200);
  assert.equal((await customer.get(accessPath)).json.publicEndpoint, null);
  assert.equal((await admin.put(endpointPath, settings)).status, 200);
  assert.equal((await admin.put('/api/admin/vms/102', { userId: stranger.userId, sshUser: 'customer' })).status, 200);
  assert.equal((await customer.get(accessPath)).status, 404);
  assert.equal((await stranger.get(accessPath)).json.publicEndpoint, null);
});

test('unified server editor saves assignment, public SSH and expiry together and rejects stale edits', async (t) => {
  const stack = await startStack();
  t.after(() => stack.stop());
  const customer = await stack.customerWith('editor-owner@example.com');
  const other = await stack.customerWith('editor-other@example.com');
  const admin = await stack.adminSession();
  const url = '/api/admin/vms/102';
  const snapshot = async () => (await admin.get('/api/admin/vms')).json.find(vm => vm.vmid === 102);
  assert.equal((await admin.put(url, { userId: customer.userId, sshUser: 'customer' })).status, 200);
  const initial = await snapshot();
  const next = {
    userId: other.userId,
    label: 'Edited server',
    sshUser: 'nextuser',
    expectedVersion: initial.editVersion,
    publicSsh: { host: 'new.example.net', port: 22022 },
    expiryChange: { extendDays: 7 },
  };
  assert.equal((await admin.put(url, { ...next, publicSsh: { ...next.publicSsh, port: null } })).status, 400);
  assert.equal((await admin.put(url, { ...next, expiryChange: { expiresAt: 'not a date' } })).status, 400);
  assert.equal((await snapshot()).editVersion, initial.editVersion);
  assert.equal((await admin.put(url, next)).status, 200);
  const changed = await snapshot();
  assert.equal(changed.userId, other.userId);
  assert.equal(changed.label, next.label);
  assert.equal(changed.sshUser, next.sshUser);
  assert.equal(changed.sshPublicHost, next.publicSsh.host);
  assert.equal(changed.sshPublicPort, next.publicSsh.port);
  assert.match(changed.expiry.expiresAt, /T/);
  assert.equal((await customer.get('/api/vms/102/ssh-access')).status, 404);
  assert.equal((await admin.put(url, { ...next, label: 'Stale edit' })).status, 409);
  assert.equal((await snapshot()).editVersion, changed.editVersion);
});
