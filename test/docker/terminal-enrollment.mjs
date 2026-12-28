// Run only in a disposable Linux container. The mock Proxmox agent executes
// the real guest script locally and OpenSSH serves the disposable login.
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { startStack, waitFor } from '../support/stack.mjs';

assert.equal(process.env.EGEEK_DISPOSABLE_ENROLLMENT_TEST, '1');
assert.equal(process.getuid(), 0);
assert.ok(fs.existsSync('/.dockerenv'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-enrollment-'));
const keygen = (name) => execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', name]);
const key = (name) => fs.readFileSync(name, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
const user = 'terminalfixture';
const home = '/home/' + user;
const authKeys = home + '/.ssh/authorized_keys';
const issuer = path.join(dir, 'ca');
const personal = path.join(dir, 'personal');
const signerSocket = path.join(dir, 'signer.sock');
const knownHosts = path.join(dir, 'known_hosts');
const principal = 'fixture-101-enrollment';
const origin = 'http://127.0.0.1:31681';
const hostKey = key('/etc/ssh/ssh_host_ed25519_key.pub');
const approved = path.join(dir, 'approved.json');

execFileSync('useradd', ['-m', '-s', '/bin/bash', user]);
execFileSync('passwd', ['-l', user]);
fs.mkdirSync('/run/sshd', { recursive: true });
keygen(issuer);
keygen(personal);
const existing = key(personal + '.pub') + ' customer-personal\n';
execFileSync('install', ['-d', '-m', '700', '-o', user, '-g', user, home + '/.ssh']);
fs.writeFileSync(authKeys, existing, { mode: 0o600 });
execFileSync('chown', [user + ':' + user, authKeys]);
fs.writeFileSync(knownHosts, '127.0.0.1 ' + hostKey + '\n');
fs.writeFileSync(approved, JSON.stringify({
  101: { host: '127.0.0.1', source: '127.0.0.1', principal, signerSocket, knownHosts, hostKey,
    caPublicKey: key(issuer + '.pub') },
}));
const sshd = spawn('/usr/sbin/sshd', ['-D', '-e', '-o', 'ListenAddress=127.0.0.1',
  '-o', 'PermitRootLogin=no', '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no'],
  { stdio: 'ignore' });
const signer = spawn('python3', ['src/terminal-signer.py'], {
  env: { ...process.env, SIGNER_SOCKET: signerSocket, SIGNER_CA_KEY: issuer,
    SIGNER_PRINCIPAL: principal, SIGNER_SOURCE: '127.0.0.1/32' },
  stdio: 'inherit',
});
let stack;
try {
  await waitFor(() => fs.existsSync(signerSocket));
  const guestWrites = [];
  let guestScript;
  let lastRequest;
  stack = await startStack({
    env: { TERMINAL_ENROLLMENTS: approved, TERMINAL_ORIGIN: origin },
    terminalAgent(vmid, script, input) {
      assert.equal(vmid, 101);
      const request = JSON.parse(input);
      guestScript = script;
      lastRequest = request;
      guestWrites.push(request.enable);
      const run = spawnSync('/usr/bin/python3', ['-c', script], {
        input: JSON.stringify(request), encoding: 'utf8', timeout: 5000,
      });
      return { code: run.status ?? 1, out: run.stdout ?? '', err: run.stderr ?? '' };
    },
  });
  stack.mock.vms.get(101).status = 'running';
  const owner = await stack.customerWith('terminal-owner@example.invalid');
  const witness = await stack.customerWith('terminal-witness@example.invalid');
  const admin = await stack.adminSession();
  const assign = (enabled, userId = owner.userId) => admin.put('/api/admin/vms/101', {
    userId, sshUser: user, linuxTerminal: enabled,
  });
  const status = async () => (await admin.get('/api/admin/vms')).json.find((vm) => vm.vmid === 101).terminal.state;
  assert.equal((await assign(true)).json.terminal.state, 'pending');
  await waitFor(async () => (await status()) === 'enabled', { what: 'terminal enrollment' });
  assert.deepEqual((await owner.get('/api/terminal/eligible')).json.vmids, [101]);
  assert.deepEqual((await witness.get('/api/terminal/eligible')).json.vmids, []);
  assert.deepEqual(guestWrites, [true]);
  assert.ok(fs.readFileSync(authKeys, 'utf8').startsWith(existing));
  assert.equal((await assign(true)).json.terminal.state, 'enabled');
  assert.equal((await assign(true, witness.userId)).status, 409);
  assert.equal((await owner.post('/api/vms/101/snapshots/snapshot/rollback')).status, 409);
  const response = await fetch(stack.customerUrl + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'terminal-owner@example.invalid', password: 'another-long-password' }),
  });
  const cookie = response.headers.getSetCookie().find(x => x.startsWith('panel_session=')).split(';')[0];
  const socket = new WebSocket(stack.customerUrl.replace('http:', 'ws:') + '/api/terminal/101', {
    headers: { Cookie: cookie, Origin: origin },
  });
  let output = '';
  socket.on('message', data => { output += data.toString(); });
  await once(socket, 'open');
  socket.send(Buffer.from('printf "enrolled:%s\\n" "$(id -un)"\n'));
  await waitFor(() => output.includes('enrolled:' + user), { what: 'real OpenSSH shell' });
  const closed = once(socket, 'close');
  assert.equal((await assign(false)).json.terminal.state, 'revoking');
  await closed;
  await waitFor(async () => (await status()) === null, { what: 'terminal authorization removed' });
  assert.deepEqual(guestWrites, [true, false]);
  assert.equal(fs.readFileSync(authKeys, 'utf8'), existing);
  assert.equal(execFileSync('ssh', ['-F', '/dev/null', '-i', personal, '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=' + knownHosts,
    '-l', user, '127.0.0.1', 'id -un'], { encoding: 'utf8' }).trim(), user);
  assert.equal((await assign(true)).status, 409);
  // Revoked access must remain a restore blocker even after removing the SSH user.
  assert.equal((await admin.put('/api/admin/vms/101', { userId: owner.userId })).status, 200);
  const restore = await owner.post('/api/vms/101/backups/restore', { id: 'pbs:backup/vm/101/2026-01-01T00:00:00Z', backupFirst: false });
  assert.equal(restore.status, 409, restore.text);
  assert.match(restore.json.error, /historical Linux terminal access/);
  assert.equal(stack.mock.vms.get(101).status, 'running');
  const rollback = await owner.post('/api/vms/101/snapshots/snapshot/rollback');
  assert.equal(rollback.status, 409, rollback.text);
  assert.match(rollback.json.error, /historical Linux terminal access/);
  assert.equal((await witness.post('/api/vms/101/snapshots/snapshot/rollback')).status, 404);
  const mismatchedGuest = spawnSync('/usr/bin/python3', ['-c', guestScript], {
    input: JSON.stringify({ ...lastRequest, enable: true, hostKey: key(personal + '.pub') }),
    encoding: 'utf8', timeout: 5000,
  });
  assert.equal(mismatchedGuest.status, 1);
  assert.match(mismatchedGuest.stderr, /Host identity differs/);
  assert.deepEqual((await owner.get('/api/terminal/eligible')).json.vmids, []);
  assert.equal(fs.readFileSync(authKeys, 'utf8'), existing);
  console.log('PASS: assignment, actual SSH, customer isolation, idempotence, revocation, retired principal and host mismatch');
} finally {
  await stack?.stop();
  signer.kill();
  sshd.kill();
}
