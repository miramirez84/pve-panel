import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';
import { startStack } from '../support/stack.mjs';

let stack, owner, other, db;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-fixture-'));
const targets = path.join(dir, 'targets.json');
const origin = 'http://127.0.0.1';

before(async () => {
  fs.writeFileSync(targets, JSON.stringify({ 101: {
    owner: 2, host: '192.0.2.10', user: 'tester', principal: 'fixture',
    signerSocket: '/tmp/fixture-signer.sock', knownHosts: '/tmp/fixture-known-hosts',
  } }));
  stack = await startStack({ env: {
    TERMINAL_TARGETS: targets, TERMINAL_ORIGIN: origin, TERMINAL_REQUIRE_SIGNER: 'true',
  } });
  owner = await stack.customerWith('owner@example.com');
  other = await stack.customerWith('other@example.com');
  assert.equal(owner.userId, 2);
  db = new DatabaseSync(path.join(stack.dir, 'panel.db'));
  db.prepare('INSERT INTO vms (vmid, user_id, ssh_user) VALUES (101, ?, ?)').run(owner.userId, 'tester');
});
after(async () => {
  db?.close();
  await stack?.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('eligibility requires account ownership and a ready QEMU VM with matching SSH user', async () => {
  assert.equal((await stack.customer().get('/api/terminal/eligible')).status, 401);
  const eligible = await owner.get('/api/terminal/eligible');
  assert.equal(eligible.status, 200);
  assert.match(eligible.headers.get('cache-control'), /no-store/);
  assert.deepEqual(eligible.json, { vmids: [101] });
  assert.deepEqual((await other.get('/api/terminal/eligible')).json, { vmids: [] });
  for (const [column, invalid, valid] of [['ssh_user', 'changed', 'tester'], ['type', 'lxc', 'qemu'], ['state', 'creating', 'ready'], ['user_id', other.userId, owner.userId]]) {
    const update = db.prepare(`UPDATE vms SET ${column}=? WHERE vmid=101`);
    update.run(invalid);
    try {
      assert.deepEqual((await owner.get('/api/terminal/eligible')).json, { vmids: [] });
      assert.deepEqual((await other.get('/api/terminal/eligible')).json, { vmids: [] });
    } finally { update.run(valid); }
  }
});

function rejectedSocket(session, vmid, requestOrigin) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(stack.customerUrl.replace('http:', 'ws:') + `/api/terminal/${vmid}`, {
      origin: requestOrigin, headers: { cookie: [...session.cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    ws.on('error', reject);
    ws.on('close', (code) => resolve(code));
  });
}

test('a wrong origin, other account, or unenrolled VM is rejected before SSH', { timeout: 10_000 }, async () => {
  assert.equal(await rejectedSocket(owner, 101, 'https://elsewhere.example'), 1008);
  assert.equal(await rejectedSocket(other, 101, origin), 1008);
  assert.equal(await rejectedSocket(owner, 102, origin), 1008);
});

test('terminal assets are served only through allowed vendor paths', async () => {
  for (const asset of ['/vendor/xterm/lib/xterm.mjs', '/vendor/xterm/css/xterm.css', '/vendor/xterm-fit/addon-fit.mjs']) {
    assert.equal((await fetch(stack.customerUrl + asset)).status, 200, asset);
  }
  assert.equal((await fetch(stack.customerUrl + '/vendor/xterm/package.json')).status, 404);
});

test('static terminal targets cannot roll back snapshots even with SSH user cleared', async () => {
  db.prepare('UPDATE vms SET ssh_user=NULL WHERE vmid=101').run();
  try {
    const r = await owner.post('/api/vms/101/snapshots/old/rollback');
    assert.equal(r.status, 409, r.text);
    assert.match(r.json.error, /historical Linux terminal access/);
    assert.equal((await other.post('/api/vms/101/snapshots/old/rollback')).status, 404);
  } finally {
    db.prepare("UPDATE vms SET ssh_user='tester' WHERE vmid=101").run();
  }
});
