import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function securityHeaders(app) {
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    if (req.url.startsWith('/branding/')) return payload;
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'same-origin');
    const html = String(reply.getHeader('content-type') ?? '').startsWith('text/html');
    // Cloudflare reads the header and applies this nonce to its injected JSD.
    const scripts = html
      ? `script-src 'self' 'nonce-${randomBytes(18).toString('base64')}' https://static.cloudflareinsights.com/beacon.min.js https://static.cloudflareinsights.com/beacon.min.js/`
      : "script-src 'self'";
    reply.header('Content-Security-Policy', [
      "default-src 'self'", scripts,
      "connect-src 'self'",
      "img-src 'self' data:",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "frame-ancestors 'none'",
    ].join('; '));
    return payload;
  });
}

// Explicit HTML routes bypass static conditional requests: every HTML document
// gets a fresh nonce and cannot reuse a cached body/header via a 304 response.
// Static JS, CSS and vendor files retain their normal caching behavior.
export function htmlPages(app, directory) {
  for (const name of fs.readdirSync(directory).filter((name) => name.endsWith('.html'))) {
    const html = fs.readFileSync(path.join(directory, name), 'utf8');
    const send = async (req, reply) => reply
      .header('Cache-Control', 'no-store')
      .type('text/html; charset=utf-8')
      .send(html);
    app.get(`/${name}`, send);
    if (name === 'index.html') app.get('/', send);
  }
}
