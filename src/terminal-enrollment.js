import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { agentExec } from './agent.js';
import { audit, db } from './db.js';
import { guestPath, locateGuest, pve } from './pve.js';
import { withAccessLock } from './sshkeys.js';

const exec = promisify(execFile);
const helper = fileURLToPath(new URL('./terminal-ssh.py', import.meta.url));
const script = readFileSync(new URL('./terminal-enroll-guest.py', import.meta.url), 'utf8');
const configPath = process.env.TERMINAL_ENROLLMENTS;
export const automaticTargets = new Map(Object.entries(configPath ? JSON.parse(readFileSync(configPath, 'utf8')) : {}));

export const staticTargets = new Map(Object.entries(process.env.TERMINAL_TARGETS
  ? JSON.parse(readFileSync(process.env.TERMINAL_TARGETS, 'utf8')) : {}));
const principals = new Set();
const caKeys = new Set();
for (const [id, target] of automaticTargets) {
  const publicKey = /^ssh-ed25519 [A-Za-z0-9+/]{68}$/;
  if (!/^\d+$/.test(id) || isIP(target.host) !== 4 || isIP(target.source) !== 4
    || !/^[a-zA-Z0-9_-]{1,80}$/.test(target.principal) || !publicKey.test(target.caPublicKey)
    || !publicKey.test(target.hostKey) || !target.signerSocket?.startsWith('/') || !target.knownHosts?.startsWith('/')
    || !readFileSync(target.knownHosts, 'utf8').split(/\r?\n/).includes(`${target.host} ${target.hostKey}`)
    || principals.has(target.principal) || caKeys.has(target.caPublicKey)) {
    throw new Error('Invalid approved Terminal Linux enrollment');
  }
  principals.add(target.principal);
  caKeys.add(target.caPublicKey);
}
if (automaticTargets.size && !process.env.TERMINAL_ORIGIN) throw new Error('Terminal enrollment requires an explicit portal origin');

db.exec(`
  CREATE TABLE IF NOT EXISTS terminal_enrollments (
    vmid INTEGER PRIMARY KEY,
    owner INTEGER NOT NULL,
    ssh_user TEXT NOT NULL,
    principal TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','enabled','failed','revoking','revoke_failed'))
  );
  CREATE TABLE IF NOT EXISTS terminal_retired_principals (
    principal TEXT PRIMARY KEY
  );
`);
const find = db.prepare('SELECT * FROM terminal_enrollments WHERE vmid=?');
const assignment = db.prepare('SELECT * FROM vms WHERE vmid=?');
const update = db.prepare('UPDATE terminal_enrollments SET state=? WHERE vmid=?');
const queued = db.prepare("SELECT * FROM terminal_enrollments WHERE state IN ('pending','revoking') ORDER BY vmid LIMIT 1");
const remove = db.prepare('DELETE FROM terminal_enrollments WHERE vmid=?');
const retired = db.prepare('SELECT 1 FROM terminal_retired_principals WHERE principal=?');
const retire = db.prepare('INSERT OR IGNORE INTO terminal_retired_principals(principal) VALUES(?)');

export function terminalEnrollment(vmid) {
  const target = automaticTargets.get(String(vmid));
  return { available: !!target && !retired.get(target.principal), state: find.get(vmid)?.state ?? null };
}

export function checkTerminalAssignment(vmid, guest, owner, user, enabled) {
  const existing = find.get(vmid);
  const target = automaticTargets.get(String(vmid));
  if (existing && (existing.owner !== owner || existing.ssh_user !== user)) {
    throw Object.assign(new Error('Disable Terminal Linux and verify revocation before changing the owner or SSH user'), { statusCode: 409 });
  }
  const row = assignment.get(vmid);
  if (enabled && (!target || guest.type !== 'qemu'
    || !user || user === 'root' || row?.created_by_customer || (row && row.state !== 'ready')
    || !db.prepare('SELECT 1 FROM users WHERE id=? AND deleting=0').get(owner))) {
    throw Object.assign(new Error('Terminal Linux requires an approved Linux VPS and a non-root SSH user'), { statusCode: 400 });
  }
  if (enabled && !existing && retired.get(target.principal)) {
    throw Object.assign(new Error('The previous terminal enrollment was revoked. Prepare a new principal before enabling access'), { statusCode: 409 });
  }
}

export function queueTerminalAssignment(req, vmid, owner, user, enabled) {
  const existing = find.get(vmid);
  if (enabled === true && (!existing || existing.state === 'failed')) {
    db.prepare(`INSERT INTO terminal_enrollments(vmid,owner,ssh_user,principal,state)
      VALUES(?,?,?,?,'pending') ON CONFLICT(vmid) DO UPDATE SET state='pending'`)
      .run(vmid, owner, user, automaticTargets.get(String(vmid)).principal);
    audit(req, vmid, 'linux_terminal_enrollment_requested');
  } else if (enabled === false && existing) {
    update.run('revoking', vmid);
    audit(req, vmid, 'linux_terminal_revocation_requested');
  }
  return terminalEnrollment(vmid);
}

export function assertTerminalRetired(vmid) {
  if (find.get(vmid)) {
    throw Object.assign(new Error('Disable Terminal Linux and verify revocation before this operation'), { statusCode: 409 });
  }
}

// Both backup restores and snapshot rollbacks can reintroduce an old CA entry.
export function assertTerminalRestoreSafe(vmid) {
  assertTerminalRetired(vmid);
  const target = automaticTargets.get(String(vmid));
  if (staticTargets.has(String(vmid)) || (target && retired.get(target.principal))
    || db.prepare("SELECT 1 FROM audit_log WHERE vmid=? AND action GLOB 'linux_terminal_*' LIMIT 1").get(vmid)) {
    throw Object.assign(new Error('Restore requires provider review of historical Linux terminal access'), { statusCode: 409 });
  }
}

export function automaticTerminalTarget(vmid, owner) {
  const row = find.get(Number(vmid));
  const target = automaticTargets.get(String(vmid));
  if (row?.state !== 'enabled' || row.owner !== owner || target?.principal !== row.principal) return null;
  return { ...target, owner, user: row.ssh_user };
}

function entryFor(vmid, target) {
  const marker = `egeek-terminal-${vmid}-${target.principal}`;
  return { marker, entry: `restrict,pty,from="${target.source}",cert-authority,principals="${target.principal}" ${target.caPublicKey} ${marker}` };
}

async function reconcile(job) {
  const vm = assignment.get(job.vmid);
  const target = automaticTargets.get(String(job.vmid));
  const enabling = job.state === 'pending';
  if (target?.principal !== job.principal) throw new Error('Enrollment approval changed');
  if (vm?.user_id !== job.owner || vm.ssh_user !== job.ssh_user || vm.state !== 'ready') throw new Error('Assignment changed');
  const guest = await locateGuest(job.vmid);
  if (guest.type !== 'qemu' || guest.status !== 'running') throw new Error('The approved guest must be running');
  const path = guestPath(guest);
  if (enabling && !/^l(?:24|26)$/.test((await pve.get(path + '/config')).ostype ?? '')) throw new Error('The guest is not configured as Linux');
  const change = async (enable) => {
    const result = await agentExec(path, ['/usr/bin/python3', '-c', script], 30_000, JSON.stringify({
      user: job.ssh_user, hostKey: target.hostKey, enable, ...entryFor(job.vmid, target),
    }));
    if (result.code !== 0 || JSON.parse(result.out).ok !== true) throw new Error('Guest agent could not verify authorized_keys');
  };
  if (!enabling) {
    await change(false);
    db.exec('BEGIN IMMEDIATE');
    try {
      retire.run(job.principal);
      remove.run(job.vmid);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return;
  }
  try {
    await change(true);
    await exec('python3', [helper, target.host, job.ssh_user, target.principal, target.signerSocket, target.knownHosts, 'socket', 'probe'], {
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, timeout: 25_000,
    });
    update.run('enabled', job.vmid);
  } catch (err) {
    try { await change(false); }
    catch { update.run('revoke_failed', job.vmid); }
    throw err;
  }
}

export function startTerminalEnrollmentWorker(log) {
  if (!automaticTargets.size) return () => {};
  let running = false;
  const timer = setInterval(async () => {
    const job = queued.get();
    if (!job || running) return;
    running = true;
    try {
      await withAccessLock(job.vmid, async () => {
        try {
          await reconcile(job);
          log.info({ vmid: job.vmid, state: job.state }, 'Terminal Linux enrollment reconciled');
        } catch {
          if (find.get(job.vmid)?.state !== 'revoke_failed') update.run(job.state === 'pending' ? 'failed' : 'revoke_failed', job.vmid);
          log.warn({ vmid: job.vmid, state: job.state }, 'Terminal Linux enrollment failed; review guest and access before retrying');
        }
      });
    } catch {
      // Backup or another SSH operation holds the lock. Leave the job queued.
    } finally {
      running = false;
    }
  }, 1000).unref();
  return () => clearInterval(timer);
}
