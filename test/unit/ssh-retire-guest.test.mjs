import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const source = fs.readFileSync(new URL('../../src/sshkeys.js', import.meta.url), 'utf8');
const script = source.split('const SCRIPT = String.raw`')[1].split('\n`;')[0];
for (const scenario of ['success', 'socket', 'malformed', 'syntax', 'reload', 'effective']) {
  test(`guest SSH retirement: ${scenario}`, () => {
    const result = spawnSync(process.env.PYTHON || (process.platform === 'win32' ? 'py' : 'python3'), ['test/support/ssh-retire-guest.py'], {
      input: JSON.stringify({ script, scenario }), encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    assert.equal(JSON.parse(result.stdout).passed, true);
  });
}
