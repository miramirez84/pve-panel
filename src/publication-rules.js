import { domainToASCII } from 'node:url';
import { isIP } from 'node:net';

export class PublicationError extends Error {
  constructor(statusCode, message) { super(message); this.statusCode = statusCode; this.expose = true; }
}
export const reject = (message, code = 409) => { throw new PublicationError(code, message); };
export const platformDomain = () => process.env.PUBLICATION_DOMAIN || 'siteapps.net';
export function hostname(value) {
  if (typeof value !== 'string' || value.length > 253) reject('Invalid domain', 400);
  const name = domainToASCII(value.trim().replace(/\.$/, '').toLowerCase());
  if (!name || name.length > 253 || isIP(name) || !name.includes('.') || name.split('.').some(
    (label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) reject('Invalid domain', 400);
  return name;
}
export function allowedAddress(ip, cidrs = process.env.PUBLICATION_SUBNETS || '') {
  if (isIP(ip) !== 4) return false;
  const number = (s) => s.split('.').reduce((n, v) => ((n << 8) | Number(v)) >>> 0, 0);
  return cidrs.split(',').some((value) => {
    const [base, size] = value.trim().split('/'); const bits = Number(size);
    if (isIP(base) !== 4 || !size || !Number.isInteger(bits) || bits < 16 || bits > 32) return false;
    const mask = (0xffffffff << (32 - bits)) >>> 0;
    return (number(ip) & mask) === (number(base) & mask);
  });
}
export function normalizePublication(input) {
  const allowed = ['name', 'description', 'kind', 'domain', 'includeWww', 'port', 'protocol', 'access', 'forceHttps'];
  if (!input || typeof input !== 'object' || Object.keys(input).some((k) => !allowed.includes(k))) reject('Invalid publication fields', 400);
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 80
      || typeof input.description !== 'string' || !input.description.trim() || input.description.length > 1000) reject('Enter an application name and description', 400);
  if (!['platform', 'custom'].includes(input.kind) || !['http', 'https'].includes(input.protocol)
      || !['https', 'http', 'cf_full', 'cf_flexible'].includes(input.access)
      || !Number.isInteger(input.port) || input.port < 1 || input.port > 65535
      || (input.includeWww !== undefined && typeof input.includeWww !== 'boolean')
      || (input.forceHttps !== undefined && typeof input.forceHttps !== 'boolean')) reject('Invalid publication options', 400);
  let domain;
  if (input.kind === 'platform') {
    const slug = String(input.domain || '').trim().toLowerCase();
    const reserved = ['www', 'mail', 'admin', 'api', 'panel', 'status', 'support', 'autodiscover', 'ftp', 'smtp', 'ns1', 'ns2'];
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug) || reserved.includes(slug)
        || input.includeWww || !['https', 'http'].includes(input.access)) reject('Invalid platform subdomain', 400);
    domain = `${slug}.${platformDomain()}`;
  } else {
    domain = hostname(input.domain);
    if (domain === platformDomain() || domain.endsWith(`.${platformDomain()}`)) reject('Use the platform subdomain option', 400);
    if (input.includeWww && domain.startsWith('www.')) reject('Enter the domain without www when grouping both names', 400);
  }
  const forceHttps = input.forceHttps ?? ['https', 'cf_full'].includes(input.access);
  if (forceHttps && ['http', 'cf_flexible'].includes(input.access)) reject('HTTPS redirection is not available for HTTP or Cloudflare Flexible', 400);
  return { name: input.name.trim(), description: input.description.trim(), kind: input.kind, domain,
    domains: input.includeWww ? [domain, hostname(`www.${domain}`)] : [domain], includeWww: !!input.includeWww,
    port: input.port, protocol: input.protocol, access: input.access, forceHttps };
}

export function reviewMessage({ id, revision, email, vmid, spec, ip, verification, adminUrl }) {
  const link = `${adminUrl.replace(/\/$/, '')}/#publications/${encodeURIComponent(id)}`;
  const text = `Nueva solicitud de publicación web\n\nCliente: ${email}\nVPS: ${vmid}\nAplicación: ${spec.name}\nDescripción: ${spec.description}\nDominios: ${spec.domains.join(', ')}\nDestino: ${spec.protocol}://${ip}:${spec.port}\nAcceso: ${spec.access}; redirección HTTPS: ${spec.forceHttps}\nRevisión: ${revision}\nComprobación: ${verification.checkedAt}; HTTP ${verification.httpStatus}\n\nRevisar con autenticación administrativa: ${link}\nEl correo no activa la publicación. No se creó una previsualización pública.`;
  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return { subject: `Publicación pendiente: ${spec.domain}`, text,
    html: `<html><body><h1>Solicitud de publicación web</h1><pre style="white-space:pre-wrap">${esc(text)}</pre></body></html>` };
}
