import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { audit, db } from '../db.js';
import { automaticTargets, automaticTerminalTarget } from '../terminal-enrollment.js';

const helper = fileURLToPath(new URL('../terminal-ssh.py', import.meta.url));
const active = new Map();
const fingerprint = (req) => createHash('sha256').update(req.cookies.panel_session ?? '').digest('hex');

export function closeLinuxTerminal(req) {
  active.get(fingerprint(req))?.();
}

export default async function terminalRoutes(app) {
  if (!process.env.TERMINAL_TARGETS && !automaticTargets.size) return;

  const targets = new Map(Object.entries(process.env.TERMINAL_TARGETS
    ? JSON.parse(readFileSync(process.env.TERMINAL_TARGETS, 'utf8')) : {}));
  const origin = new URL(process.env.TERMINAL_ORIGIN);
  if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && origin.hostname === '127.0.0.1')) {
    throw new Error('The Linux terminal requires HTTPS or local test access');
  }
  for (const [vmid, target] of targets) {
    if (automaticTargets.has(vmid)) throw new Error('Terminal enrollments may not overlap with static targets');
    if (!/^\d+$/.test(vmid) || !isIP(target.host) || !Number.isSafeInteger(target.owner)
      || !/^[a-z_][a-z0-9_-]{0,31}$/.test(target.user) || target.user === 'root'
      || !/^[a-zA-Z0-9_-]{1,80}$/.test(target.principal)
      || !(target.signerSocket?.startsWith('/') || target.caKey?.startsWith('/'))
      || (process.env.TERMINAL_REQUIRE_SIGNER === 'true' && !target.signerSocket?.startsWith('/'))
      || !target.knownHosts?.startsWith('/')) {
      throw new Error('Invalid Linux terminal enrollment');
    }
  }

  const owned = db.prepare("SELECT 1 FROM vms v JOIN users u ON u.id=v.user_id WHERE v.vmid=? AND v.user_id=? AND v.ssh_user=? AND v.type='qemu' AND v.state='ready' AND u.deleting=0");
  const eligible = (vmid, owner) => {
    const target = targets.get(vmid) ?? automaticTerminalTarget(vmid, owner);
    return target?.owner === owner && owned.get(Number(vmid), owner, target.user) ? target : null;
  };

  app.addHook('preClose', async () => {
    for (const close of active.values()) close();
  });

  app.get('/api/terminal/eligible', { preHandler: app.authenticate }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { vmids: [...targets.keys(), ...automaticTargets.keys()].filter((vmid) => eligible(vmid, req.account.id)).map(Number) };
  });

  app.get('/api/terminal/:vmid', {
    websocket: true,
    preHandler: app.authenticate,
  }, (client, req) => {
    const vmid = req.params.vmid;
    const owner = req.account.id;
    const target = eligible(vmid, owner);
    const session = fingerprint(req);
    if (!target || req.headers.origin !== origin.origin || !req.cookies.panel_session
      || active.has(session) || active.size >= 8) {
      client.close(1008, 'Terminal unavailable');
      return;
    }

    const child = spawn('python3', [
      helper, target.host, target.user, target.principal, target.signerSocket ?? target.caKey,
      target.knownHosts, target.signerSocket ? 'socket' : 'key',
    ], {
      env: { PATH: '/usr/bin:/bin', TERM: 'xterm-256color', LANG: 'C.UTF-8' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const expires = Math.min(Date.now() + 30 * 60_000, req.user.exp * 1000);
    const timer = setInterval(() => {
      if (Date.now() >= expires || !eligible(vmid, owner)) close();
    }, 1000);
    function close() {
      if (active.get(session) !== close) return;
      active.delete(session);
      clearInterval(timer);
      child.stdin.destroy();
      child.kill();
      client.close();
    }
    active.set(session, close);
    child.on('error', close);
    child.on('close', close);
    child.stdin.on('error', close);
    client.on('close', close);
    client.on('error', close);
    child.stdout.on('data', (data) => {
      if (client.readyState !== 1 || client.bufferedAmount > 512 * 1024) return close();
      client.send(data, { binary: true });
    });
    client.on('message', (data, binary) => {
      if (data.length > 16_384 || child.stdin.writableLength > 64 * 1024) return close();
      if (binary) {
        child.stdin.write(JSON.stringify({ input: data.toString('base64') }) + '\n');
        return;
      }
      try {
        const { cols, rows } = JSON.parse(data);
        if (!Number.isInteger(cols) || !Number.isInteger(rows)
          || cols < 1 || cols > 500 || rows < 1 || rows > 250) return close();
        child.stdin.write(JSON.stringify({ cols, rows }) + '\n');
      } catch {
        close();
      }
    });
    audit(req, Number(vmid), 'linux_terminal_open');
  });
}
