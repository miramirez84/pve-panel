import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import WebSocket from 'ws';
import { startStack } from '../support/stack.mjs';

test('terminal enrollment is private, origin-bound, and invalidated by reassignment', async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'egeek-terminal-test-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const targets = path.join(work, 'targets.json');
  const origin = 'http://127.0.0.1:31681';
  fs.writeFileSync(targets, JSON.stringify({
    501: {
      host: '192.0.2.25', owner: 2, user: 'pilot', principal: 'pilot-501',
      caKey: '/test/ca', knownHosts: '/test/known_hosts',
    },
  }));
  const stack = await startStack({ env: { TERMINAL_TARGETS: targets, TERMINAL_ORIGIN: origin } });
  let db;
  t.after(() => {
    db?.close();
    return stack.stop();
  });
  const owner = await stack.customerWith('owner@example.invalid');
  const witness = await stack.customerWith('witness@example.invalid');
  assert.equal(owner.userId, 2);
  db = new DatabaseSync(path.join(stack.dir, 'panel.db'));
  db.prepare('INSERT INTO vms(vmid, user_id, ssh_user) VALUES(501, ?, ?)').run(owner.userId, 'pilot');

  assert.deepEqual((await owner.get('/api/terminal/eligible')).json, { vmids: [501] });
  assert.deepEqual((await witness.get('/api/terminal/eligible')).json, { vmids: [] });
  assert.equal((await stack.customer().get('/api/terminal/eligible')).status, 401);

  async function refused(email, from) {
    const response = await fetch(stack.customerUrl + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'another-long-password' }),
    });
    assert.equal(response.status, 200);
    const session = response.headers.getSetCookie().find((cookie) => cookie.startsWith('panel_session='));
    const socket = new WebSocket(stack.customerUrl.replace('http:', 'ws:') + '/api/terminal/501', {
      headers: { Cookie: session.split(';')[0], Origin: from },
    });
    assert.equal((await once(socket, 'close'))[0], 1008);
  }
  await refused('witness@example.invalid', origin);
  await refused('owner@example.invalid', 'https://example.invalid');

  db.prepare('UPDATE vms SET user_id=? WHERE vmid=501').run(witness.userId);
  assert.deepEqual((await owner.get('/api/terminal/eligible')).json, { vmids: [] });
  assert.deepEqual((await witness.get('/api/terminal/eligible')).json, { vmids: [] });
  await refused('owner@example.invalid', origin);
  await refused('witness@example.invalid', origin);
});
