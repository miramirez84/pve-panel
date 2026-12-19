import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { db, audit } from './db.js';
import { sendMail } from './mail.js';
import { normalizePublication, platformDomain, PublicationError, reject, reviewMessage } from './publication-rules.js';
import { connectorRequest, connectorConfigured } from './publication-connector.js';
import { privatePublicationAddress, destinationAuthorization } from './publication-destination.js';

db.exec(`
 CREATE TABLE IF NOT EXISTS web_vm_settings(vmid INTEGER PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0,
   address TEXT NOT NULL, quota INTEGER NOT NULL DEFAULT 5);
 CREATE TABLE IF NOT EXISTS web_publications(id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, vmid INTEGER NOT NULL,
   revision INTEGER NOT NULL DEFAULT 1, active_revision INTEGER, active_vmid INTEGER, state TEXT NOT NULL DEFAULT 'draft',
   token TEXT NOT NULL, error TEXT, exposure_unknown INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
 CREATE TABLE IF NOT EXISTS web_revisions(publication_id TEXT NOT NULL, revision INTEGER NOT NULL, vmid INTEGER NOT NULL, spec TEXT NOT NULL,
   verification TEXT, approved_by INTEGER, approved_at TEXT, decision TEXT, reason TEXT,
   reviewed_by INTEGER, reviewed_at TEXT, review_snapshot TEXT,
   PRIMARY KEY(publication_id,revision));
 CREATE TABLE IF NOT EXISTS web_names(name TEXT PRIMARY KEY, publication_id TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS web_jobs(id INTEGER PRIMARY KEY, publication_id TEXT NOT NULL, revision INTEGER NOT NULL,
   kind TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', error TEXT, attempts INTEGER NOT NULL DEFAULT 0,
   UNIQUE(publication_id,revision,kind));
 CREATE INDEX IF NOT EXISTS web_publications_owner ON web_publications(user_id,vmid);
 UPDATE web_jobs SET state='pending' WHERE state='running';
 CREATE TRIGGER IF NOT EXISTS web_disable_after_unassign AFTER DELETE ON vms BEGIN
   UPDATE web_vm_settings SET enabled=0 WHERE vmid=OLD.vmid;
 END;
 CREATE TRIGGER IF NOT EXISTS web_disable_after_transfer AFTER UPDATE OF user_id ON vms
 WHEN OLD.user_id!=NEW.user_id BEGIN
   UPDATE web_vm_settings SET enabled=0 WHERE vmid=OLD.vmid;
 END;
`);
// Additive upgrade: keep existing revisions, approvals and persistent jobs.
for (const [table,column,definition] of [['web_revisions','checks','TEXT'],['web_jobs','next_attempt_at','INTEGER NOT NULL DEFAULT 0']]) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c=>c.name===column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
const sql = (s) => db.prepare(s);
const transaction = (fn) => { db.exec('BEGIN IMMEDIATE'); try { const result = fn(); db.exec('COMMIT'); return result; } catch (e) { db.exec('ROLLBACK'); throw e; } };
const busy = (p) => ['activating', 'disabling', 'removing'].includes(p.state);
const enabled = () => process.env.PUBLICATIONS_ENABLED === 'true';
const requireAdministrator = (req) => { if (!req?.account?.is_admin) reject('Administrator access required', 403); };
export const webSettings = (vmid) => {
  const s = sql('SELECT * FROM web_vm_settings WHERE vmid=?').get(vmid);
  return { enabled: !!s?.enabled, address: s?.address || '', quota: s?.quota ?? 5, available: enabled() && connectorConfigured(), domain: platformDomain() };
};
export function assertNoWebExposure(vmid) {
  if (sql(`SELECT 1 FROM web_publications p WHERE (vmid=? OR active_vmid=?) AND
    (active_revision IS NOT NULL OR exposure_unknown=1 OR state IN ('activating','disabling','removing') OR EXISTS
     (SELECT 1 FROM web_jobs j WHERE j.publication_id=p.id AND j.state IN ('pending','running') AND j.kind!='notify'))`).get(vmid,vmid)) {
    reject('Deactivate and confirm all web publications before changing or deleting this VPS');
  }
}
export function assertNoCustomerWebExposure(userId) {
  for (const p of sql('SELECT DISTINCT vmid FROM web_publications WHERE user_id=?').all(userId)) assertNoWebExposure(p.vmid);
}
export function saveWebSettings(vmid, data) {
  if (!sql("SELECT 1 FROM vms WHERE vmid=? AND state='ready'").get(vmid)) reject('Server not found', 404);
  if (!data || Object.keys(data).some((k) => !['enabled', 'address', 'quota'].includes(k)) || typeof data.enabled !== 'boolean'
    || typeof data.address!=='string' || !Number.isInteger(data.quota) || data.quota < 1 || data.quota > 100) reject('Invalid publication settings', 400);
  const address=data.address.trim();
  if ((data.enabled || address) && !privatePublicationAddress(address)) reject('Enter a permitted private IPv4 address',400);
  if (data.enabled && sql('SELECT 1 FROM web_vm_settings WHERE enabled=1 AND address=? AND vmid!=?').get(address,vmid)) reject('This address is already authorized for another VPS');
  const old = webSettings(vmid);
  if (old.address !== address || !data.enabled) assertNoWebExposure(vmid);
  if (old.address!==address && sql(`SELECT 1 FROM web_publications p JOIN web_revisions r ON r.publication_id=p.id AND r.revision=p.revision
    WHERE p.vmid=? AND (p.state='pending' OR (r.approved_at IS NOT NULL AND p.state NOT IN ('disabled','retired')))`).get(vmid)) {
    reject('Resolve pending or approved requests before changing this destination');
  }
  const n = sql("SELECT COUNT(*) n FROM web_publications WHERE (vmid=? OR active_vmid=?) AND state!='retired'").get(vmid,vmid).n;
  if (data.quota < n) reject('Quota is lower than the number of reserved publications');
  sql(`INSERT INTO web_vm_settings(vmid,enabled,address,quota) VALUES(?,?,?,?) ON CONFLICT(vmid)
    DO UPDATE SET enabled=excluded.enabled,address=excluded.address,quota=excluded.quota`).run(vmid, +data.enabled, address, data.quota);
  return webSettings(vmid);
}

export function createPublicationService(deps = {}) {
  const connector = deps.connector || connectorRequest;
  const txt = deps.txt || ((name) => dns.resolveTxt(name));
  const mail = deps.mail || sendMail;
  const isAvailable = deps.available || (() => enabled() && connectorConfigured());
  const jobNow = deps.jobNow || Date.now;
  const checking = new Set();
  let working = false;
  const get = (id) => { const p = sql('SELECT * FROM web_publications WHERE id=?').get(id); if (!p) reject('Publication not found', 404); return p; };
  const revision = (p, number = p.revision) => {
    const r = sql('SELECT * FROM web_revisions WHERE publication_id=? AND revision=?').get(p.id, number);
    return { ...r, spec: JSON.parse(r.spec), verification: r.verification ? JSON.parse(r.verification) : null };
  };
  function owner(req, vmid) {
    const v = sql("SELECT v.* FROM vms v JOIN users u ON u.id=v.user_id WHERE v.vmid=? AND v.user_id=? AND v.state='ready' AND u.deleting=0").get(vmid, req.account.id);
    if (!v) reject('Server not found', 404);
    return v;
  }
  function mine(req, id) {
    const p = get(id); if (p.user_id !== req.account.id) reject('Publication not found', 404);
    owner(req, p.vmid); if (p.active_vmid) owner(req,p.active_vmid); return p;
  }
  function eligible(p) {
    const v = sql("SELECT v.* FROM vms v JOIN users u ON u.id=v.user_id WHERE v.vmid=? AND v.user_id=? AND v.state='ready' AND u.deleting=0").get(p.vmid, p.user_id);
    if (!v) reject('Server ownership changed');
    const settings = webSettings(p.vmid);
    if (!isAvailable() || !settings.enabled || !privatePublicationAddress(settings.address)) reject('Web publications are not enabled for this VPS');
    return settings;
  }
  function visible(p) {
    const r = revision(p);
    const jobs = sql('SELECT kind,state,error,attempts,next_attempt_at AS nextAttemptAt FROM web_jobs WHERE publication_id=? AND revision=?').all(p.id, p.revision);
    return { id: p.id, vmid: p.vmid, userId: p.user_id, revision: p.revision, state: p.state,
      exposureUnknown:!!p.exposure_unknown, activeRevision: p.active_revision, activeVmid:p.active_vmid, active: p.active_revision ? revision(p, p.active_revision).spec : null,
      spec: r.spec, verification: r.verification, checks:r.checks ? JSON.parse(r.checks) : null, decision: r.decision, reason: r.reason, approvedBy: r.approved_by,
      approvedAt: r.approved_at, error: p.error, createdAt: p.created_at, jobs,
      dns: r.spec.kind === 'custom' ? { name: `_egeek-verify.${r.spec.domain}`, type: 'TXT', value: p.token,
        address: process.env.PUBLICATION_PUBLIC_IP || '51.161.7.119' } : null };
  }
  function names(p, spec) {
    for (const name of spec.domains) {
      const existing = sql('SELECT publication_id FROM web_names WHERE name=?').get(name);
      if (existing && existing.publication_id !== p.id) reject('Domain is already reserved');
      sql('INSERT OR IGNORE INTO web_names(name,publication_id) VALUES(?,?)').run(name, p.id);
    }
  }
  function queue(p, kind) {
    sql(`INSERT INTO web_jobs(publication_id,revision,kind) VALUES(?,?,?) ON CONFLICT(publication_id,revision,kind)
      DO UPDATE SET state='pending',error=NULL,next_attempt_at=0 WHERE web_jobs.state='error'`).run(p.id, p.revision, kind);
  }
  const countReserved = (vmid, except = '') => sql("SELECT COUNT(*) n FROM web_publications WHERE (vmid=? OR active_vmid=?) AND state!='retired' AND id!=?").get(vmid,vmid,except).n;
  function newRevision(p, spec, vmid=p.vmid) {
    const n = p.revision + 1;
    sql('INSERT INTO web_revisions(publication_id,revision,vmid,spec) VALUES(?,?,?,?)').run(p.id, n, vmid, JSON.stringify(spec));
    sql("UPDATE web_publications SET revision=?,vmid=?,state='draft',error=NULL WHERE id=?").run(n,vmid,p.id);
    names(p, spec); return get(p.id);
  }
  async function check(p, stage = 'all') {
    const settings = eligible(p); const r = revision(p);
    const snapshot={revision:p.revision,address:settings.address,checks:r.checks?JSON.parse(r.checks):{}};
    const stamp=()=>new Date().toISOString();
    const persist=()=>{
      const current=get(p.id);eligible(current);
      if(current.revision!==snapshot.revision||webSettings(current.vmid).address!==snapshot.address||current.state!==p.state) reject('Publication changed during verification',409);
      sql('UPDATE web_revisions SET checks=? WHERE publication_id=? AND revision=?').run(JSON.stringify(snapshot.checks),p.id,p.revision);
    };
    const pass=(key,status='ok')=>{snapshot.checks[key]={status,checkedAt:stamp()};persist();};
    {
      if(stage==='all'||stage==='property') snapshot.checks={};
      if(stage==='dns') delete snapshot.checks.app;
      sql('UPDATE web_revisions SET verification=NULL WHERE publication_id=? AND revision=?').run(p.id,p.revision);
      if(p.state==='ready'){sql("UPDATE web_publications SET state='draft' WHERE id=?").run(p.id);p={...p,state:'draft'};}
    }
    try { if (r.spec.kind === 'custom') {
      let records;
      try { records = await txt(`_egeek-verify.${r.spec.domain}`); } catch { reject('DNS verification TXT record was not found', 422); }
      if (!records.some((parts) => parts.join('') === p.token)) reject('DNS verification TXT record does not match', 422);
      pass('property');
    } else pass('property','not_needed');
    } catch(error){snapshot.checks.property={status:'issue',checkedAt:stamp(),error:error.expose?error.message:'Verification failed'};delete snapshot.checks.dns;delete snapshot.checks.app;persist();throw error;}
    if(stage==='property')return null;
    // The connector checks DNS, unmanaged NPM conflicts and HTTP from the proxy side.
    let result;
    try {
      result = await connector('/v1/check', { id: p.id, ...r.spec, address: settings.address,
        revision:p.revision, destinationAuthorization:destinationAuthorization(p,settings),
        ...(stage==='dns'?{stage:'dns'}:{}), publicIp: process.env.PUBLICATION_PUBLIC_IP || '51.161.7.119' });
    } catch(error){
      if(!['app','dns'].includes(error.stage)){persist();throw error;}
      const key=error.stage==='app'?'app':'dns';
      if(key==='app')pass('dns');
      snapshot.checks[key]={status:'issue',checkedAt:stamp(),error:error.expose?error.message:'Verification failed'};
      if(key==='dns')delete snapshot.checks.app;persist();throw error;
    }
    if(stage==='dns'){
      if(result.dnsValid!==true)reject('Invalid publication connector response',502);
      pass('dns');return null;
    }
    if (!Number.isInteger(result.httpStatus) || result.httpStatus < 100 || result.httpStatus > 599) reject('Application did not return HTTP', 422);
    pass('dns');pass('app');snapshot.checks.app.httpStatus=result.httpStatus;persist();
    eligible(p);
    return { checkedAt: new Date().toISOString(), httpStatus: result.httpStatus, address: settings.address,
      reachable: true, healthy: result.httpStatus < 400, revision: p.revision };
  }
  const event = (req, p, action, detail = {}) => audit(req, p.vmid, `web_${action}`, { publicationId: p.id, revision: p.revision, ...detail });
  const service = {
    list(req, vmid) {
      owner(req,vmid); return {settings:webSettings(vmid),reserved:countReserved(vmid),
        targets:sql("SELECT v.vmid,v.label FROM vms v JOIN web_vm_settings s ON s.vmid=v.vmid WHERE v.user_id=? AND v.state='ready' AND s.enabled=1 ORDER BY v.vmid").all(req.account.id),
        publications:sql("SELECT * FROM web_publications WHERE (vmid=? OR active_vmid=?) AND user_id=? AND state!='retired' ORDER BY created_at DESC").all(vmid,vmid,req.account.id).map(visible)};
    },
    all(req) { requireAdministrator(req); return sql("SELECT p.*,u.email FROM web_publications p LEFT JOIN users u ON u.id=p.user_id WHERE p.state!='retired' ORDER BY p.created_at DESC").all().map((p) => ({ ...visible(p), email: p.email, address: webSettings(p.vmid).address })); },
    detail(req, id, admin = false) {
      if (admin) requireAdministrator(req);
      const p = admin ? get(id) : mine(req, id);
      return { ...visible(p), ...(admin ? { email: sql('SELECT email FROM users WHERE id=?').get(p.user_id)?.email, address: webSettings(p.vmid).address } : {}),
        history: sql('SELECT revision,vmid,spec,verification,decision,reason,approved_by,approved_at,reviewed_by,reviewed_at,review_snapshot FROM web_revisions WHERE publication_id=? ORDER BY revision DESC').all(id)
          .map((r) => ({ ...r, spec: JSON.parse(r.spec), verification: r.verification ? JSON.parse(r.verification) : null,
            reviewSnapshot: r.review_snapshot ? JSON.parse(r.review_snapshot) : null, review_snapshot: undefined })) };
    },
    create(req, vmid, input) {
      owner(req, vmid); const spec = normalizePublication(input);
      return transaction(() => {
        const p = { id: crypto.randomUUID(), vmid, user_id: req.account.id, revision: 1 };
        const settings = eligible(p);
        if (countReserved(vmid) >= settings.quota) reject('Publication quota exceeded');
        sql('INSERT INTO web_publications(id,user_id,vmid,token) VALUES(?,?,?,?)').run(p.id, p.user_id, vmid, crypto.randomBytes(24).toString('hex'));
        sql('INSERT INTO web_revisions(publication_id,revision,vmid,spec) VALUES(?,?,?,?)').run(p.id,1,vmid,JSON.stringify(spec));
        names(p, spec); event(req, p, 'created'); return visible(get(p.id));
      });
    },
    edit(req, id, input) {
      const p = mine(req, id); if (busy(p) || p.state === 'retired') reject('Publication operation is in progress');
      if(input?.expectedRevision!==undefined&&input.expectedRevision!==p.revision)reject('Publication changed during verification',409);
      if (p.state === 'activation_error' && p.exposure_unknown) reject('Retry or deactivate the uncertain activation before editing');
      const vmid = input?.vmid ?? p.vmid;
      if (!Number.isSafeInteger(vmid) || vmid<1) reject('Invalid publication fields',400);
      owner(req,vmid);const settings=eligible({...p,vmid});
      const spec = normalizePublication(input && Object.fromEntries(Object.entries(input).filter(([k])=>!['vmid','expectedRevision'].includes(k)))); const old = revision(p).spec;
      if (spec.domain !== old.domain || spec.kind !== old.kind) reject('Create a new publication to change its domain');
      return transaction(() => {
        if (countReserved(vmid,p.id)>=settings.quota) reject('Publication quota exceeded');
        const next=newRevision(p,spec,vmid);event(req,next,'edited');return visible(next);
      });
    },
    async verify(req, id, stage='all', expectedRevision) {
      if(!['all','property','dns','app'].includes(stage))reject('Invalid verification stage',400);
      let p = mine(req, id); if (!['draft','ready','active'].includes(p.state)) reject('Publication is not editable');
      if(expectedRevision!==undefined&&expectedRevision!==p.revision)reject('Publication changed during verification',409);
      if(checking.has(id))reject('Verification is already in progress',409);
      checking.add(id);
      const n = p.revision; const previousState = p.state;
      try {
        const result = await check(p,stage); p = mine(req, id);
        if (p.revision !== n || ![previousState,previousState==='ready'?'draft':previousState].includes(p.state) || busy(p) || p.state === 'retired') reject('Publication changed during verification');
        if(!result){sql('UPDATE web_publications SET error=NULL WHERE id=?').run(id);event(req,p,'verified_stage',{stage});return visible(p);}
        sql('UPDATE web_revisions SET verification=? WHERE publication_id=? AND revision=?').run(JSON.stringify(result), id, n);
        if (!revision(p).approved_at) sql("UPDATE web_publications SET state='ready',error=NULL WHERE id=?").run(id);
        event(req, p, 'verified', { httpStatus: result.httpStatus }); return visible(get(id));
      } catch (e) { if (get(id).revision === n && !busy(get(id))) sql('UPDATE web_publications SET error=? WHERE id=?').run(e.expose ? e.message : 'Verification failed', id); throw e; }
      finally{checking.delete(id);}
    },
    submit(req, id, expectedRevision) {
      const p = mine(req, id); eligible(p); const r = revision(p);
      if(expectedRevision!==undefined&&expectedRevision!==p.revision)reject('Publication changed during verification',409);
      if (p.state !== 'ready' || !r.verification || Date.now() - Date.parse(r.verification.checkedAt) > 15 * 60000
        || r.verification.address !== webSettings(p.vmid).address) reject('Check the application again before requesting activation');
      transaction(() => { sql("UPDATE web_publications SET state='pending',error=NULL WHERE id=?").run(id); queue(p, 'notify'); event(req, p, 'submitted'); });
      return visible(get(id));
    },
    decide(req, id, data) {
      requireAdministrator(req);
      const p = get(id);
      if (!data || Object.keys(data).some((k) => !['revision', 'decision', 'reason'].includes(k)) || data.revision !== p.revision
        || !['approve', 'changes', 'reject'].includes(data.decision) || (data.reason !== undefined && (typeof data.reason !== 'string' || data.reason.length > 1000))) reject('Invalid or outdated review', 409);
      if (p.state !== 'pending') reject('This version is not awaiting review');
      if (data.decision !== 'approve' && !data.reason?.trim()) reject('Enter a reason for the customer', 400);
      eligible(p);
      transaction(() => {
        sql('UPDATE web_revisions SET reviewed_by=?,reviewed_at=?,review_snapshot=? WHERE publication_id=? AND revision=?')
          .run(req.account.id, new Date().toISOString(), JSON.stringify({vmid:p.vmid,spec:revision(p).spec,verification:revision(p).verification,address:webSettings(p.vmid).address}),id,p.revision);
        sql('UPDATE web_revisions SET decision=?,reason=?,approved_by=?,approved_at=? WHERE publication_id=? AND revision=?').run(
          data.decision, data.reason?.trim() || null, data.decision === 'approve' ? req.account.id : null,
          data.decision === 'approve' ? new Date().toISOString() : null, id, p.revision);
        sql('UPDATE web_publications SET state=?,error=NULL WHERE id=?').run(data.decision === 'approve' ? 'activating' : data.decision === 'changes' ? 'changes_requested' : 'rejected', id);
        if (data.decision === 'approve') queue(p, 'activate'); event(req, p, data.decision);
      }); return visible(get(id));
    },
    action(req, id, action, admin = false) {
      if (admin) requireAdministrator(req);
      const p = admin ? get(id) : mine(req, id); if (busy(p) || p.state === 'retired') reject('Publication operation is in progress');
      if (action === 'reactivate') {
        if (p.state !== 'disabled') reject('Publication is not disabled');
        return transaction(() => visible(newRevision(p, revision(p).spec)));
      }
      if (action === 'retry') {
        if (!revision(p).approved_at || p.state !== 'activation_error') reject('No approved activation to retry');
        eligible(p); sql("UPDATE web_publications SET state='activating',error=NULL WHERE id=?").run(id); queue(p, 'activate');
      } else if (action === 'resend') {
        if (!admin || p.state !== 'pending') reject('No pending review notification');
        const j = sql("SELECT state FROM web_jobs WHERE publication_id=? AND revision=? AND kind='notify'").get(id, p.revision);
        if (j?.state !== 'error') reject('Notification has not failed'); queue(p, 'notify');
      } else if (['disable', 'retire'].includes(action)) {
        transaction(() => { sql('UPDATE web_publications SET state=?,error=NULL WHERE id=?').run(action === 'disable' ? 'disabling' : 'removing', id); queue(p, action); });
      } else reject('Invalid publication action', 400);
      event(req, p, action); return visible(get(id));
    },
    async work() {
      if (working || !isAvailable()) return; working = true;
      try {
        const job = sql("SELECT * FROM web_jobs WHERE state='pending' AND next_attempt_at<=? ORDER BY id LIMIT 1").get(jobNow()); if (!job) return;
        sql("UPDATE web_jobs SET state='running',attempts=attempts+1 WHERE id=? AND state='pending'").run(job.id);
        const p = get(job.publication_id); const r = revision(p, job.revision);
        try {
          if (p.revision === job.revision && ((job.kind === 'activate' && p.state === 'active' && p.active_revision === job.revision)
            || (job.kind === 'disable' && p.state === 'disabled' && p.active_revision === null)
            || (job.kind === 'retire' && p.state === 'retired'))) {
            // Recover a crash after the state commit but before the job acknowledgement.
            sql("UPDATE web_jobs SET state='done',error=NULL WHERE id=?").run(job.id); return;
          }
          if (p.revision !== job.revision || p.state === 'retired' || (job.kind === 'notify' && p.state !== 'pending')) {
            sql("UPDATE web_jobs SET state='obsolete' WHERE id=?").run(job.id); return;
          }
          if (job.kind === 'notify') {
            const email = sql('SELECT email FROM users WHERE id=?').get(p.user_id)?.email;
            const adminUrl = process.env.PUBLICATION_ADMIN_URL || 'http://localhost:3001';
            const u = new URL(adminUrl);
            if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new Error('Invalid administrative URL');
            await mail({ to: 'admin@egeek.cloud', ...reviewMessage({ id: p.id, revision: p.revision, email, vmid: p.vmid,
              spec: r.spec, ip: r.verification.address, verification: r.verification, adminUrl }) });
          } else if (job.kind === 'activate') {
            if (!r.approved_at || r.decision !== 'approve' || p.state !== 'activating') reject('This publication revision is not approved');
            const verification = await check(p); const settings = eligible(p);
            sql('UPDATE web_publications SET exposure_unknown=1 WHERE id=?').run(p.id);
            const result = await connector('/v1/apply', { id: p.id, revision: p.revision, ...r.spec, address: settings.address,
              destinationAuthorization:destinationAuthorization(p,settings) });
            if (result.online !== true || result.revision !== p.revision) reject('NPM has not confirmed the approved revision', 502);
            // Transfer/IP changes are blocked while this persistent job is running.
            eligible(p);
            transaction(() => {
              sql("UPDATE web_publications SET state='active',active_revision=?,active_vmid=?,error=NULL,exposure_unknown=0 WHERE id=?").run(p.revision,p.vmid,p.id);
              sql('UPDATE web_revisions SET verification=? WHERE publication_id=? AND revision=?').run(JSON.stringify(verification), p.id, p.revision);
              sql('DELETE FROM web_names WHERE publication_id=?').run(p.id); names(p, r.spec);
            });
          } else {
            const result = await connector('/v1/remove', { id: p.id, retire: job.kind === 'retire' });
            if (result.disabled !== true || (job.kind === 'retire' && result.retired !== true)) reject('NPM has not confirmed removal', 502);
            transaction(() => {
              sql('UPDATE web_publications SET state=?,active_revision=NULL,active_vmid=NULL,exposure_unknown=0,error=NULL WHERE id=?').run(job.kind === 'retire' ? 'retired' : 'disabled', p.id);
              if (job.kind === 'retire') sql('DELETE FROM web_names WHERE publication_id=?').run(p.id);
            });
          }
          sql("UPDATE web_jobs SET state='done',error=NULL WHERE id=?").run(job.id);
          event({ account: { id: p.user_id }, ip: 'worker' }, p, `job_${job.kind}_done`);
        } catch (e) {
          const error = e instanceof PublicationError ? e.message : `Publication ${job.kind} failed; inspect administrative configuration`;
          if(e.statusCode===503&&e.message==='Connector is busy; retry after checking job status'&&job.attempts<4){
            sql("UPDATE web_jobs SET state='pending',error=?,next_attempt_at=? WHERE id=?").run(error,jobNow()+[3000,6000,12000,24000][job.attempts],job.id);
            event({account:{id:p.user_id},ip:'worker'},p,'job_waiting',{kind:job.kind});return;
          }
          sql("UPDATE web_jobs SET state='error',error=? WHERE id=?").run(error, job.id);
          if (job.kind !== 'notify') sql('UPDATE web_publications SET state=?,error=? WHERE id=?').run(
            job.kind === 'activate' ? 'activation_error' : 'operation_error', error, p.id);
          event({ account: { id: p.user_id }, ip: 'worker' }, p, 'job_failed', { kind: job.kind });
        }
      } finally { working = false; }
    },
  };
  return service;
}
export const publications = createPublicationService();
export function startPublicationWorker() {
  if (!enabled()) return;
  const timer = setInterval(() => publications.work().catch(() => {}), 3000); timer.unref();
}
