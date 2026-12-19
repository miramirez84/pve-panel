import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import { normalizePublication, platformDomain, PublicationError, reject } from '../src/publication-rules.js';
import { CertificateJournal } from './certificate-journal.js';
import { assertAuthorizedDestination } from '../src/publication-destination.js';

const sameNames = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const marked = (row, id, userId) => row.owner_user_id === userId && row.meta?.egeek_publication === id;
const expires = (row) => {
  const value = String(row.expires_on || '').replace(' ', 'T');
  return Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(value) ? value : `${value}Z`);
};

export function probeApplication(spec) {
  return new Promise((resolve, rejectPromise) => {
    const transport = spec.protocol === 'https' ? https : http;
    const req = transport.request({ hostname: spec.address, port: spec.port, method: 'GET', path: '/',
      signal: AbortSignal.timeout(8000), agent: false,
      headers: { host: spec.domain, 'user-agent': 'eGeek-publication-check/1' },
      ...(spec.protocol === 'https' ? { servername: spec.domain, rejectUnauthorized: true, minVersion: 'TLSv1.2' } : {}),
    }, (res) => {
      // Never follow redirects, buffer HTML, return cookies or render customer content.
      resolve({ httpStatus: res.statusCode }); res.destroy();
    });
    req.setTimeout(7000, () => req.destroy());
    req.on('error', (cause) => {
      const error = new PublicationError(422, 'Application unreachable or HTTPS certificate invalid');
      error.cause = cause; rejectPromise(error);
    });
    req.end();
  });
}

export function npmClient() {
  const base = process.env.NPM_API_URL || 'http://127.0.0.1:8181/api';
  const url = new URL(base);
  if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:' || url.username || url.password) throw new Error('NPM API must be on the local host');
  let token; let expiry = 0;
  return async function request(path, method = 'GET', body, retried = false) {
    if (!token || Date.now() >= expiry) {
      const login = await fetch(`${base}/tokens`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identity: process.env.NPM_EMAIL, secret: fs.readFileSync(process.env.NPM_PASSWORD_FILE, 'utf8').trim() }), signal: AbortSignal.timeout(15000) });
      if (!login.ok) throw new PublicationError(502, 'NPM service account authentication failed');
      const data = await login.json();
      if (!data.token || data.requires_2fa) throw new PublicationError(502, 'Configure the dedicated NPM API service account');
      token = data.token; expiry = Date.now() + 15 * 60000;
    }
    const response = await fetch(`${base}${path}`, { method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(170000) });
    if (response.status === 401 && !retried) { token = null; return request(path, method, body, true); }
    if (response.status === 404) return null;
    if (!response.ok) throw new PublicationError(502, `NPM operation failed (HTTP ${response.status}); check the private service logs`);
    return response.status === 204 ? true : response.json();
  };
}

let cfCache;
async function cloudflareRanges() {
  if (cfCache && Date.now() - cfCache.at < 3600000) return cfCache.ranges;
  const r = await fetch('https://www.cloudflare.com/ips-v4', { signal: AbortSignal.timeout(10000), redirect: 'error' });
  if (!r.ok) throw new PublicationError(502, 'Cloudflare address verification unavailable');
  const text = await r.text(); if (text.length > 8192) throw new Error('Invalid Cloudflare address list');
  const ranges = text.trim().split(/\s+/).filter((s) => /^\d+\.\d+\.\d+\.\d+\/\d+$/.test(s));
  if (!ranges.length) throw new Error('Empty Cloudflare address list');
  cfCache = { at: Date.now(), ranges: ranges.join(',') }; return cfCache.ranges;
}

export function createConnector({ npm = npmClient(), userId = Number(process.env.NPM_USER_ID),
  platformCertificateId = Number(process.env.NPM_PLATFORM_CERTIFICATE_ID), resolve4 = dns.resolve4,
  journal = new CertificateJournal(process.env.NPM_STATE_FILE),
  httpPort = Number(process.env.NPM_HTTP_PORT || 80), httpsPort = Number(process.env.NPM_HTTPS_PORT || 443),
  getCloudflareRanges = cloudflareRanges, probe = probeApplication,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  if (!Number.isInteger(userId) || userId <= 0) throw new Error('NPM_USER_ID is required');
  if (![httpPort,httpsPort].every((port)=>Number.isInteger(port)&&port>=1&&port<=65535)) throw new Error('Invalid local NPM listener ports');
  let locked = false;
  function specOf(data) {
    if (!data || !/^[a-f0-9-]{36}$/.test(data.id || '')) reject('Unapproved publication destination', 400);
    assertAuthorizedDestination(data);
    const suffix = `.${platformDomain()}`;
    const domain = data.kind === 'platform' && String(data.domain).endsWith(suffix) ? data.domain.slice(0, -suffix.length) : data.domain;
    const spec = normalizePublication(Object.fromEntries(['name', 'description', 'kind', 'includeWww', 'port', 'protocol', 'access', 'forceHttps']
      .map((k) => [k, data[k]]).concat([['domain', domain]])));
    if (!sameNames(spec.domains, data.domains || [])) reject('Invalid publication domains', 400);
    return { ...spec, id: data.id, address: data.address, revision: data.revision };
  }
  async function hosts() { return await npm('/nginx/proxy-hosts') || []; }
  async function conflicts(spec, proxies) {
    noConflicts(proxies, spec);
    for (const path of ['/nginx/redirection-hosts', '/nginx/dead-hosts']) {
      const rows = await npm(path);
      if (!Array.isArray(rows)) reject('Cannot inspect existing NPM domain reservations', 502);
      // Only proxy hosts can belong to this integration. Other host types always conflict.
      noConflicts(rows.map((r) => ({...r, owner_user_id: -1})), spec);
    }
  }
  function ownedHost(rows, id) {
    if (rows.some((r) => r.meta?.egeek_publication === id && r.owner_user_id !== userId)) reject('Managed NPM resource ownership changed; reconcile it before retrying');
    const matches = rows.filter((r) => marked(r, id, userId));
    if (matches.length > 1) reject('Duplicate managed NPM resources require administrative reconciliation');
    return matches[0];
  }
  function noConflicts(rows, spec) {
    for (const row of rows) if (!marked(row, spec.id, userId) && row.domain_names.some((n) =>
      spec.domains.some((d) => d === n || (n.startsWith('*.') && d.endsWith(n.slice(1)))))) reject('Domain is already configured outside this publication');
  }
  async function dnsCheck(spec, publicIp) {
    const expected = process.env.PUBLICATION_PUBLIC_IP || '51.161.7.119';
    if (publicIp !== expected) reject('Invalid public routing address');
    let ranges;
    if (spec.kind === 'platform' || spec.access.startsWith('cf_')) ranges = await getCloudflareRanges();
    for (const name of spec.domains) {
      let ips; try { ips = await resolve4(name); } catch { reject('DNS A record was not found', 422); }
      // CF's published list also has /13-/15 ranges; allowedAddress deliberately
      // restricts VPS subnets to /16+, so expand only the CF list for this check.
      const inCloudflare = (ip) => ranges.split(',').some((s) => {
        const [base, bitsText] = s.split('/'); const bits = +bitsText;
        const int = (v) => v.split('.').reduce((n, x) => ((n << 8) | +x) >>> 0, 0);
        const mask = (0xffffffff << (32 - bits)) >>> 0;
        return (int(ip) & mask) === (int(base) & mask);
      });
      if (!ips.length || !ips.every((ip) => ranges ? inCloudflare(ip) : ip === expected)) reject('DNS does not match the selected public access mode', 422);
    }
  }
  async function check(data) {
    const spec = specOf(data);
      if(data.stage!==undefined&&data.stage!=='dns')reject('Invalid verification stage',400);
      try{await conflicts(spec, await hosts()); await dnsCheck(spec, data.publicIp);}
      catch(error){error.stage='dns';throw error;}
      if(data.stage==='dns')return {dnsValid:true};
      try{return await probe(spec);}catch(error){error.stage='app';throw error;}
  }
  function hostData(spec, certificateId) {
    let advanced = '';
    if (spec.includeWww) {
      const scheme = ['http', 'cf_flexible'].includes(spec.access) ? 'http' : 'https';
      advanced += `if ($host != "${spec.domain}") { return 301 ${scheme}://${spec.domain}$request_uri; }\n`;
    }
    if (spec.protocol === 'https') advanced += `proxy_ssl_server_name on;\nproxy_ssl_name ${spec.domain};\nproxy_ssl_verify on;\nproxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;\n`;
    return { domain_names: spec.domains, forward_scheme: spec.protocol, forward_host: spec.address,
      forward_port: spec.port, certificate_id: certificateId, ssl_forced: spec.forceHttps,
      hsts_enabled: false, hsts_subdomains: false, http2_support: !!certificateId, block_exploits: true,
      caching_enabled: false, allow_websocket_upgrade: true, trust_forwarded_proto: spec.access === 'cf_flexible',
      access_list_id: 0, locations: [], advanced_config: advanced,
      meta: { egeek_publication: spec.id, egeek_revision: spec.revision } };
  }
  function journalCertificate(entry,rows) {
    let row;
    if (entry.certificateId) {
      row=rows.find((item)=>item.id===entry.certificateId);
      if (!row) reject('Managed certificate disappeared; reconcile the certificate journal before retrying');
    } else {
      const candidates=rows.filter((item)=>!entry.baselineIds.includes(item.id) && item.owner_user_id===userId
        && item.provider==='letsencrypt' && sameNames(item.domain_names,entry.domains));
      if (candidates.length>1) reject('Ambiguous certificate creation; administrative reconciliation required');
      row=candidates[0];
      if (row) journal.acknowledge(entry.publicationId,entry.domains,row.id);
    }
    if (row && (row.owner_user_id!==userId || row.provider!=='letsencrypt' || !sameNames(row.domain_names,entry.domains))) reject('Managed certificate ownership or names changed; reconcile before retrying');
    return row;
  }
  async function certificate(spec) {
    if (spec.kind !== 'platform' && ['http', 'cf_flexible'].includes(spec.access)) return 0;
    const rows = await npm('/nginx/certificates') || [];
    if (spec.kind === 'platform') {
      const c = rows.find((r) => r.id === platformCertificateId && r.owner_user_id === userId
        && r.domain_names.includes(`*.${platformDomain()}`));
      if (!c || !(expires(c) > Date.now())) reject('Platform wildcard certificate is missing or expired');
      return c.id;
    }
    for (const entry of journal.records(spec.id)) {
      const row=journalCertificate(entry,rows);
      if (row && spec.domains.every((name)=>row.domain_names.includes(name))) {
        if (!(expires(row)>Date.now())) reject('Certificate issuance is pending or failed; inspect NPM before retrying');
        return row.id;
      }
      if (!row && sameNames(entry.domains,spec.domains)) reject('Certificate creation outcome is unconfirmed; inspect NPM and the certificate journal before retrying');
    }
    if (rows.some((row)=>row.owner_user_id===userId && sameNames(row.domain_names,spec.domains))) reject('Certificate domains already exist outside this publication journal; reconcile before issuing');
    journal.begin(spec.id,spec.domains,rows.map((row)=>row.id));
    const c = await npm('/nginx/certificates', 'POST', { provider: 'letsencrypt', domain_names: spec.domains,
      meta: { dns_challenge: false } });
    if (!c?.id) reject('NPM did not confirm certificate issuance', 502);
    if (c.owner_user_id!==userId || c.provider!=='letsencrypt' || !sameNames(c.domain_names,spec.domains)) reject('NPM did not confirm certificate ownership',502);
    journal.acknowledge(spec.id,spec.domains,c.id);
    return c.id;
  }
  async function exclusive(fn) {
    if (locked) reject('Connector is busy; retry after checking job status', 503);
    locked = true; try { return await fn(); } finally { locked = false; }
  }
  const matchesDesired = (row, desired) => Object.keys(desired).every((key) => {
    if (key === 'meta') return row.meta?.egeek_revision === desired.meta.egeek_revision;
    if (key === 'domain_names') return sameNames(row.domain_names, desired.domain_names);
    return typeof desired[key] === 'boolean' ? !!row[key] === desired[key] : JSON.stringify(row[key]) === JSON.stringify(desired[key]);
  });
  return {
    check,
    async health() { await hosts(); return { ready: true, destinationAuthorization:true,
      destinationAuthorizationRequired:process.env.PUBLICATION_DESTINATION_AUTH_REQUIRED==='true' }; },
    apply: (data) => exclusive(async () => {
      const spec = specOf(data);
      if (!Number.isInteger(spec.revision) || spec.revision < 1) reject('Invalid publication revision', 400);
      await probe(spec);
      const rows = await hosts(); await conflicts(spec, rows);
      const before = ownedHost(rows, spec.id); const cert = await certificate(spec); const desired = hostData(spec, cert);
      let after; let actual;
      try {
        // A timeout after creation is reconciled using the opaque publication
        // marker and the dedicated owner's ID, never by domain name alone.
        if (before) {
          after = matchesDesired(before, desired) && before.enabled && before.meta?.nginx_online === true ? before : await npm(`/nginx/proxy-hosts/${before.id}`, 'PUT', desired);
          if (!before.enabled) await npm(`/nginx/proxy-hosts/${before.id}/enable`, 'POST');
        } else after = await npm('/nginx/proxy-hosts', 'POST', desired);
        if (!after?.id) reject('NPM did not confirm publication creation', 502);
        actual = await npm(`/nginx/proxy-hosts/${after.id}`);
        if (!actual || !marked(actual, spec.id, userId) || !actual.enabled || actual.meta?.nginx_online !== true
          || !matchesDesired(actual, desired)) reject('NPM configuration is not online', 502);
        // NPM's online acknowledgement can precede the new Nginx workers accepting
        // connections. Retry only the read, never host/certificate mutations.
        let routed;
        for (let attempt=0; attempt<4; attempt++) {
          try {
            routed = await probe({...spec, address:'127.0.0.1',port:cert?httpsPort:httpPort,protocol:cert?'https':'http'});
            break;
          } catch (error) {
            console.warn('NPM route verification failed', { attempt:attempt+1, code:error.cause?.code || error.code || error.name });
            if (attempt===3) throw new PublicationError(502, 'NPM has not confirmed the approved revision');
            await wait([250,750,1500][attempt]);
          }
        }
        if (!Number.isInteger(routed.httpStatus) || routed.httpStatus<100 || routed.httpStatus>599) reject('NPM route did not return HTTP',502);
        return { id: actual.id, revision: spec.revision, online: true, httpStatus:routed.httpStatus };
      } catch (error) {
        // If NPM definitively rejected the new config, restore the previous
        // active one. Unknown transport outcomes are resolved by the next retry.
        if (after?.id && (after.meta?.nginx_online === false || actual?.meta?.nginx_online === false)) {
          if (before) await npm(`/nginx/proxy-hosts/${before.id}`, 'PUT', Object.fromEntries(Object.keys(desired).map((k) => [k, before[k]])));
          else await npm(`/nginx/proxy-hosts/${after.id}/disable`, 'POST');
        }
        throw error;
      }
    }),
    remove: (data) => exclusive(async () => {
      if (!/^[a-f0-9-]{36}$/.test(data.id || '') || typeof data.retire !== 'boolean') reject('Invalid removal request', 400);
      const row = ownedHost(await hosts(), data.id);
      if (row) {
        if (data.retire) await npm(`/nginx/proxy-hosts/${row.id}`, 'DELETE');
        else if (row.enabled) await npm(`/nginx/proxy-hosts/${row.id}/disable`, 'POST');
        const actual = await npm(`/nginx/proxy-hosts/${row.id}`);
        if (actual && (data.retire || actual.enabled)) reject('NPM has not confirmed removal', 502);
      }
      if (data.retire) {
        const rows=await npm('/nginx/certificates') || [];
        for (const entry of journal.records(data.id)) {
          const c=entry.certificateId && !rows.some((row)=>row.id===entry.certificateId) ? null : journalCertificate(entry,rows);
          if (!c && !entry.certificateId) reject('Certificate creation outcome is unconfirmed; reconcile before withdrawing');
          if (c) {
            if (c.id===platformCertificateId) reject('Shared certificate cannot be retired with a publication');
            await npm(`/nginx/certificates/${c.id}`, 'DELETE');
            if (await npm(`/nginx/certificates/${c.id}`)) reject('NPM has not confirmed certificate removal',502);
          }
          journal.forget(data.id,entry.domains);
        }
      }
      return { disabled: true, retired: data.retire };
    }),
  };
}
