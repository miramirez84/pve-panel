import crypto from 'node:crypto';
import { db, audit } from './db.js';
import { locateGuest, guestPath, pve, invalidateGuestCache, clusterGuests } from './pve.js';
import { agentExec } from './agent.js';

export class SshAccessError extends Error {
  constructor(status, message) {
    super(message);
    this.statusCode = status;
    this.expose = true;
  }
}

const KEY_RE = /^(ssh-(?:ed25519|rsa)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)\s+([A-Za-z0-9+/]+={0,3})(?:\s+.*)?$/;

export function parsePublicKey(value) {
  const key = String(value ?? '').trim();
  if (/[\r\n]/.test(key)) throw new SshAccessError(400, 'Add one SSH public key at a time');
  const match = KEY_RE.exec(key);
  if (!match) throw new SshAccessError(400, 'Use one OpenSSH public key (ssh-ed25519, RSA, ECDSA or FIDO2)');
  let blob;
  try { blob = Buffer.from(match[2], 'base64'); } catch { throw new SshAccessError(400, 'The SSH public key is not valid base64'); }
  if (blob.length < 32 || blob.toString('base64').replace(/=+$/, '') !== match[2].replace(/=+$/, '')) {
    throw new SshAccessError(400, 'The SSH public key data is invalid');
  }
  const algorithmLength = blob.readUInt32BE(0);
  const algorithm = blob.subarray(4, 4 + algorithmLength).toString('ascii');
  if (algorithm !== match[1]) throw new SshAccessError(400, 'The SSH key type does not match its data');
  const fingerprint = `SHA256:${crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
  return { key, fingerprint };
}

const SCRIPT = String.raw`
import json, os, pwd, re, shutil, subprocess, sys, tempfile

data = json.load(sys.stdin)
user = data['user']
if not re.fullmatch(r'[a-z_][a-z0-9_-]{0,31}', user):
    raise SystemExit('invalid user')
try:
    account = pwd.getpwnam(user)
except KeyError:
    raise SystemExit('user does not exist')

home = account.pw_dir
ssh_dir = os.path.join(home, '.ssh')
auth = os.path.join(ssh_dir, 'authorized_keys')
begin = '# BEGIN PVE PANEL CUSTOMER KEYS'
end = '# END PVE PANEL CUSTOMER KEYS'

def atomic_write(path, content, mode, uid=0, gid=0):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix='.pve-panel-', dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, 'w') as f:
            f.write(content)
        os.chmod(tmp, mode)
        os.chown(tmp, uid, gid)
        os.replace(tmp, path)
    except:
        try: os.unlink(tmp)
        except FileNotFoundError: pass
        raise

if data['action'] == 'revoke':
    # An administrator can retire managed access without enabling passwords.
    # Backups never enter the panel's database, logs or HTTP responses.
    if account.pw_uid == 0:
        raise SystemExit('refusing to retire the root account')
    conf = '/etc/ssh/sshd_config.d/90-pve-panel-' + user + '.conf'
    auth2 = os.path.join(ssh_dir, 'authorized_keys2')
    for path in [home, ssh_dir, auth, auth2, conf]:
        if os.path.islink(path):
            raise SystemExit('refusing symbolic link in SSH access paths')
    old = open(auth).read() if os.path.exists(auth) else ''
    other = open(auth2).read() if os.path.exists(auth2) else ''
    pattern = re.compile(r'(?ms)^' + re.escape(begin) + r'\n.*?^' + re.escape(end) + r'\n?')
    unmanaged = pattern.sub('', old)
    if begin in unmanaged or end in unmanaged:
        raise SystemExit('malformed managed key block; manual review required')
    os.makedirs('/root/pve-panel-access-backups', mode=0o700, exist_ok=True)
    os.chmod('/root/pve-panel-access-backups', 0o700)
    backup = tempfile.mkdtemp(prefix=user + '-', dir='/root/pve-panel-access-backups')
    for path in [auth, auth2, conf]:
        if os.path.exists(path):
            target = os.path.join(backup, os.path.basename(path))
            shutil.copyfile(path, target)
            os.chmod(target, 0o600)
    atomic_write(conf, 'Match User ' + user + '\n    PasswordAuthentication no\n    KbdInteractiveAuthentication no\n', 0o600)
    active_services = [s for s in ['ssh', 'sshd'] if subprocess.run(['systemctl', 'is-active', '--quiet', s], capture_output=True).returncode == 0]
    socket_active = any(subprocess.run(['systemctl', 'is-active', '--quiet', s], capture_output=True).returncode == 0 for s in ['ssh.socket', 'sshd.socket'])
    # Socket activation can leave sshd inactive and its runtime directory absent.
    # Future socket-spawned processes read the new configuration directly.
    if socket_active and not active_services:
        if os.path.islink('/run/sshd'):
            raise SystemExit('refusing symbolic link in SSH runtime path')
        os.makedirs('/run/sshd', mode=0o755, exist_ok=True)
    test = subprocess.run(['/usr/sbin/sshd', '-t'], text=True, capture_output=True)
    if test.returncode:
        saved = os.path.join(backup, os.path.basename(conf))
        if os.path.exists(saved):
            atomic_write(conf, open(saved).read(), 0o600)
        else:
            os.unlink(conf)
        raise SystemExit('sshd configuration is invalid; configuration restored')
    reloaded = False
    for service in active_services:
        reload = subprocess.run(['systemctl', 'reload', service], text=True, capture_output=True)
        if reload.returncode == 0:
            reloaded = True
            break
    if not reloaded and not (socket_active and not active_services):
        raise SystemExit('could not reload SSH; assignment retained, inspect protected backup')
    effective = subprocess.run(['/usr/sbin/sshd', '-T', '-C', 'user=' + user + ',host=localhost,addr=127.0.0.1'], text=True, capture_output=True)
    if effective.returncode or not all(line in effective.stdout.splitlines() for line in ['passwordauthentication no', 'kbdinteractiveauthentication no']):
        raise SystemExit('password restrictions not effective; assignment retained, manual review required')
    if os.path.exists(auth):
        atomic_write(auth, unmanaged, 0o600, account.pw_uid, account.pw_gid)
        if open(auth).read() != unmanaged:
            raise SystemExit('could not verify authorized_keys')
    external = any(line.strip() and not line.lstrip().startswith('#') for line in (unmanaged + '\n' + other).splitlines())
    print(json.dumps({'ok': True, 'externalKeysRemain': external}))
    sys.exit(0)
elif data['action'] == 'sync':
    os.makedirs(ssh_dir, mode=0o700, exist_ok=True)
    os.chmod(ssh_dir, 0o700)
    os.chown(ssh_dir, account.pw_uid, account.pw_gid)
    old = ''
    try:
        with open(auth) as f: old = f.read()
    except FileNotFoundError: pass
    pattern = re.compile(r'(?ms)^' + re.escape(begin) + r'\n.*?^' + re.escape(end) + r'\n?')
    unmanaged = pattern.sub('', old).rstrip('\n')
    keys = data.get('keys', [])
    managed = begin + '\n' + ('\n'.join(keys) + '\n' if keys else '') + end
    content = (unmanaged + '\n' if unmanaged else '') + managed + '\n'
    atomic_write(auth, content, 0o600, account.pw_uid, account.pw_gid)
elif data['action'] == 'password':
    conf = '/etc/ssh/sshd_config.d/90-pve-panel-' + user + '.conf'
    backup = None
    if os.path.exists(conf):
        with open(conf) as f: backup = f.read()
    if data['disabled']:
        atomic_write(conf, 'Match User ' + user + '\n    PasswordAuthentication no\n    KbdInteractiveAuthentication no\n', 0o600)
    else:
        try: os.unlink(conf)
        except FileNotFoundError: pass
    test = subprocess.run(['/usr/sbin/sshd', '-t'], text=True, capture_output=True)
    if test.returncode:
        if backup is None:
            try: os.unlink(conf)
            except FileNotFoundError: pass
        else:
            atomic_write(conf, backup, 0o600)
        raise SystemExit(test.stderr.strip() or 'sshd configuration is invalid')
    reload = subprocess.run(['systemctl', 'reload', 'ssh'], text=True, capture_output=True)
    if reload.returncode:
        reload = subprocess.run(['systemctl', 'reload', 'sshd'], text=True, capture_output=True)
    if reload.returncode:
        raise SystemExit(reload.stderr.strip() or 'could not reload SSH')
else:
    raise SystemExit('unknown action')
print('ok')
`;

const command = ['python3', '-c', SCRIPT];

async function readyLinuxVm(vmid, userId) {
  const row = db.prepare('SELECT * FROM vms WHERE vmid = ? AND user_id = ?').get(vmid, userId);
  if (!row?.ssh_user) throw new SshAccessError(403, 'SSH key management is not enabled for this server');
  if (row.type !== 'qemu') throw new SshAccessError(400, 'SSH key management currently supports QEMU virtual machines only');
  const guest = await locateGuest(vmid);
  const path = guestPath(guest);
  const [status, cfg] = await Promise.all([pve.get(`${path}/status/current`), pve.get(`${path}/config`)]);
  if (/^w/.test(cfg.ostype ?? '')) throw new SshAccessError(400, 'SSH key management currently supports Linux only');
  if (status.status !== 'running') throw new SshAccessError(409, 'Start the server before changing SSH access');
  if (!status.agent) throw new SshAccessError(409, 'The QEMU guest agent is not available in this server');
  return { row, path };
}

const installedKeys = db.prepare(`
  SELECT k.id, k.public_key FROM ssh_keys k JOIN vm_ssh_keys vk ON vk.key_id = k.id
  WHERE vk.vmid = ? ORDER BY k.id
`);

async function sync(vmid, row, path) {
  const keys = installedKeys.all(vmid).map((x) => x.public_key);
  const result = await agentExec(path, command, 60_000, JSON.stringify({ action: 'sync', user: row.ssh_user, keys }));
  if (result.code !== 0 || !result.out.includes('ok')) {
    throw new SshAccessError(502, `Could not update authorized_keys: ${(result.err || result.out || `exit ${result.code}`).trim()}`);
  }
}

export function listKeys(userId) {
  return db.prepare(`SELECT id, name, public_key AS publicKey, fingerprint, created_at AS createdAt
                     FROM ssh_keys WHERE user_id = ? ORDER BY name, id`).all(userId);
}

export function addKey(req, name, value) {
  if (!name.trim()) throw new SshAccessError(400, 'Give the SSH key a name');
  const parsed = parsePublicKey(value);
  try {
    const result = db.prepare('INSERT INTO ssh_keys (user_id, name, public_key, fingerprint) VALUES (?, ?, ?, ?)')
      .run(req.account.id, name.trim(), parsed.key, parsed.fingerprint);
    audit(req, null, 'ssh_key_added', { keyId: Number(result.lastInsertRowid), fingerprint: parsed.fingerprint });
    return { id: Number(result.lastInsertRowid), name: name.trim(), publicKey: parsed.key, fingerprint: parsed.fingerprint };
  } catch (err) {
    if (/UNIQUE/.test(err.message)) throw new SshAccessError(409, 'This SSH key is already in your account');
    throw err;
  }
}

export function deleteKey(req, keyId) {
  const key = db.prepare('SELECT * FROM ssh_keys WHERE id = ? AND user_id = ?').get(keyId, req.account.id);
  if (!key) throw new SshAccessError(404, 'SSH key not found');
  const used = db.prepare('SELECT COUNT(*) AS n FROM vm_ssh_keys WHERE key_id = ?').get(keyId).n;
  if (used) throw new SshAccessError(409, 'Remove this key from every server before deleting it');
  db.prepare('DELETE FROM ssh_keys WHERE id = ?').run(keyId);
  audit(req, null, 'ssh_key_deleted', { keyId, fingerprint: key.fingerprint });
}

export function accessInfo(userId, vmid) {
  const row = db.prepare('SELECT ssh_user, ssh_password_disabled, ssh_public_host, ssh_public_port FROM vms WHERE vmid = ? AND user_id = ?').get(vmid, userId);
  if (!row) throw new SshAccessError(404, 'Server not found');
  const installed = db.prepare('SELECT key_id FROM vm_ssh_keys WHERE vmid = ? AND user_id = ?').all(vmid, userId).map((x) => x.key_id);
  return {
    enabled: !!row.ssh_user, user: row.ssh_user, passwordDisabled: !!row.ssh_password_disabled, installedKeyIds: installed,
    publicEndpoint: row.ssh_user && row.ssh_public_host && row.ssh_public_port
      ? { host: row.ssh_public_host, port: row.ssh_public_port } : null,
  };
}

async function installKeyUnlocked(req, vmid, keyId) {
  const key = db.prepare('SELECT * FROM ssh_keys WHERE id = ? AND user_id = ?').get(keyId, req.account.id);
  if (!key) throw new SshAccessError(404, 'SSH key not found');
  const { row, path } = await readyLinuxVm(vmid, req.account.id);
  db.prepare('INSERT OR IGNORE INTO vm_ssh_keys (vmid, key_id, user_id) VALUES (?, ?, ?)').run(vmid, keyId, req.account.id);
  try { await sync(vmid, row, path); } catch (err) {
    db.prepare('DELETE FROM vm_ssh_keys WHERE vmid = ? AND key_id = ?').run(vmid, keyId);
    throw err;
  }
  audit(req, vmid, 'ssh_key_installed', { keyId, fingerprint: key.fingerprint, user: row.ssh_user });
}

async function removeKeyUnlocked(req, vmid, keyId) {
  const link = db.prepare(`SELECT vk.*, k.fingerprint FROM vm_ssh_keys vk JOIN ssh_keys k ON k.id = vk.key_id
                           WHERE vk.vmid = ? AND vk.key_id = ? AND vk.user_id = ?`).get(vmid, keyId, req.account.id);
  if (!link) throw new SshAccessError(404, 'This key is not installed on the server');
  const { row, path } = await readyLinuxVm(vmid, req.account.id);
  if (row.ssh_password_disabled && installedKeys.all(vmid).length <= 1) {
    throw new SshAccessError(409, 'Enable password access or install another key before removing the last key');
  }
  db.prepare('DELETE FROM vm_ssh_keys WHERE vmid = ? AND key_id = ?').run(vmid, keyId);
  try { await sync(vmid, row, path); } catch (err) {
    db.prepare('INSERT INTO vm_ssh_keys (vmid, key_id, user_id) VALUES (?, ?, ?)').run(vmid, keyId, req.account.id);
    throw err;
  }
  audit(req, vmid, 'ssh_key_removed', { keyId, fingerprint: link.fingerprint, user: row.ssh_user });
}

async function setPasswordAccessUnlocked(req, vmid, disabled) {
  const { row, path } = await readyLinuxVm(vmid, req.account.id);
  if (disabled && installedKeys.all(vmid).length === 0) throw new SshAccessError(409, 'Install at least one SSH key first');
  const result = await agentExec(path, command, 60_000,
    JSON.stringify({ action: 'password', user: row.ssh_user, disabled }));
  if (result.code !== 0 || !result.out.includes('ok')) {
    throw new SshAccessError(502, `Could not change SSH password access: ${(result.err || result.out || `exit ${result.code}`).trim()}`);
  }
  db.prepare('UPDATE vms SET ssh_password_disabled = ? WHERE vmid = ?').run(disabled ? 1 : 0, vmid);
  audit(req, vmid, disabled ? 'ssh_password_disabled' : 'ssh_password_enabled', { user: row.ssh_user });
}

// The panel has one backend process. Hold this lock across guest-agent awaits
// so a customer's in-flight install/password change cannot race retirement.
const accessBusy = new Set();
export function assertSshAccessIdle(vmid) {
  if (db.prepare("SELECT 1 FROM backup_jobs WHERE vmid=? AND state IN ('queued','running')").get(vmid)) throw new SshAccessError(409, 'Wait for the backup or restore to finish');
  if (accessBusy.has(vmid)) throw new SshAccessError(409, 'SSH access is being changed; try again when it finishes');
}
export async function withAccessLock(vmid, action) {
  assertSshAccessIdle(vmid);
  accessBusy.add(vmid);
  try { return await action(); } finally { accessBusy.delete(vmid); }
}
export const installKey = (req, vmid, keyId) => withAccessLock(vmid, () => installKeyUnlocked(req, vmid, keyId));
export const removeKey = (req, vmid, keyId) => withAccessLock(vmid, () => removeKeyUnlocked(req, vmid, keyId));
export const setPasswordAccess = (req, vmid, disabled) => withAccessLock(vmid, () => setPasswordAccessUnlocked(req, vmid, disabled));

export async function adminUnassign(req, vmid, expected, checkExposure) {
  return withAccessLock(vmid, async () => {
    const row = db.prepare('SELECT * FROM vms WHERE vmid = ?').get(vmid);
    if (!row) throw new SshAccessError(404, 'Server assignment not found; refresh the server list');
    if (row.user_id !== expected.userId || (row.ssh_user || '') !== expected.sshUser) {
      throw new SshAccessError(409, 'Server assignment changed; refresh and confirm again');
    }
    if (!['ready', 'failed'].includes(row.state)) throw new SshAccessError(409, 'Wait for the current server operation to finish');
    checkExposure(vmid);
    if (expected.missing === true) {
      // An API failure is never evidence of absence. Force an uncached lookup.
      if ((await clusterGuests(true)).has(vmid)) {
        throw new SshAccessError(409, 'Server exists in Proxmox; refresh and use Unassign');
      }
      checkExposure(vmid);
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM vm_ssh_keys WHERE vmid = ?').run(vmid);
        db.prepare('DELETE FROM vms WHERE vmid = ? AND user_id = ?').run(vmid, row.user_id);
        db.exec('COMMIT');
      } catch (err) { db.exec('ROLLBACK'); throw err; }
      invalidateGuestCache();
      audit(req, vmid, 'admin_vm_missing_removed', { user: row.ssh_user });
      return { unassigned: true, externalKeysRemain: false, missing: true };
    }
    let externalKeysRemain = false;
    if (row.ssh_user) {
      const { path } = await readyLinuxVm(vmid, row.user_id);
      const result = await agentExec(path, command, 60_000, JSON.stringify({ action: 'revoke', user: row.ssh_user }));
      let report;
      try { report = JSON.parse(result.out); } catch { /* fail closed on incomplete guest output */ }
      if (result.code !== 0 || report?.ok !== true || typeof report.externalKeysRemain !== 'boolean') {
        throw new SshAccessError(502, 'Could not verify SSH cleanup. Assignment retained; SSH access may be partially restricted. Review the guest and its protected backups before retrying');
      }
      externalKeysRemain = report.externalKeysRemain;
      db.prepare('DELETE FROM vm_ssh_keys WHERE vmid = ?').run(vmid);
      db.prepare('UPDATE vms SET ssh_password_disabled = 1 WHERE vmid = ?').run(vmid);
      audit(req, vmid, 'admin_ssh_access_retired', { user: row.ssh_user, externalKeysRemain });
    } else if (row.ssh_password_disabled || installedKeys.all(vmid).length) {
      throw new SshAccessError(409, 'SSH access records have no configured user; manual review required');
    }
    checkExposure(vmid);
    db.prepare('DELETE FROM vms WHERE vmid = ? AND user_id = ?').run(vmid, row.user_id);
    invalidateGuestCache();
    audit(req, vmid, 'admin_vm_unassign', { user: row.ssh_user, externalKeysRemain });
    return { unassigned: true, externalKeysRemain };
  });
}
