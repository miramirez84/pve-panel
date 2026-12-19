import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { securityHeaders, htmlPages } from '../../src/security-headers.js';
import { fileURLToPath } from 'node:url';

test('HTML gets a fresh CSP nonce, narrow Analytics permission and no cached 304', async () => {
  const app = Fastify();
  securityHeaders(app);
  htmlPages(app, fileURLToPath(new URL('../../web/customer/', import.meta.url)));
  try {
    for (const url of ['/', '/index.html', '/console.html']) {
      const first = await app.inject({ url });
      const second = await app.inject({ url, headers: { 'if-none-match': '*', 'if-modified-since': 'Wed, 01 Jan 2030 00:00:00 GMT' } });
      assert.equal(first.statusCode, 200);
      assert.equal(second.statusCode, 200);
      const csp = first.headers['content-security-policy'];
      const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
      assert.equal(Buffer.from(nonce, 'base64').length, 18);
      assert.ok(!second.headers['content-security-policy'].includes(nonce));
      const scripts = csp.split(';').find((p) => p.trim().startsWith('script-src'));
      assert.ok(scripts.includes("'self'"));
      assert.ok(scripts.includes('https://static.cloudflareinsights.com/beacon.min.js/'));
      assert.ok(!scripts.includes('unsafe-inline'));
      assert.ok(!scripts.includes('unsafe-eval'));
      assert.ok(!scripts.includes('kaspersky'));
      assert.match(csp, /connect-src 'self';/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.equal(first.headers['x-frame-options'], 'DENY');
      assert.equal(first.headers['cache-control'], 'no-store');
      assert.equal(first.headers.etag, undefined);
      assert.equal(first.headers['last-modified'], undefined);
      assert.equal(second.body, first.body);
    }
  } finally { await app.close(); }
});

test('API replies do not allow external scripts or carry HTML nonces', async () => {
  const app = Fastify();
  securityHeaders(app);
  app.get('/api/example', async () => ({ ok: true }));
  try {
    const response = await app.inject('/api/example');
    assert.match(response.headers['content-security-policy'], /script-src 'self';/);
    assert.ok(!response.headers['content-security-policy'].includes('nonce-'));
  } finally { await app.close(); }
});
