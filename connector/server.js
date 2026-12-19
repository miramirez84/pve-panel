import https from 'node:https';
import fs from 'node:fs';
import { createConnector } from './core.js';
import { PublicationError } from '../src/publication-rules.js';

const required = ['CONNECTOR_CERT_FILE', 'CONNECTOR_KEY_FILE', 'CONNECTOR_CA_FILE', 'CONNECTOR_CLIENT_FINGERPRINT',
  'NPM_USER_ID', 'NPM_EMAIL', 'NPM_PASSWORD_FILE', 'NPM_PLATFORM_CERTIFICATE_ID', 'NPM_HTTP_PORT', 'NPM_HTTPS_PORT','NPM_STATE_FILE'];
for (const name of required) if (!process.env[name]) throw new Error(`Missing ${name}`);
if (process.env.PUBLICATION_DESTINATION_AUTH_REQUIRED!=='true' && !process.env.PUBLICATION_SUBNETS) throw new Error('Configure delegated destination authorization or legacy subnets');
const connector = createConnector();
const fingerprint = process.env.CONNECTOR_CLIENT_FINGERPRINT.replace(/:/g, '').toLowerCase();
const server = https.createServer({
  cert: fs.readFileSync(process.env.CONNECTOR_CERT_FILE), key: fs.readFileSync(process.env.CONNECTOR_KEY_FILE),
  ca: fs.readFileSync(process.env.CONNECTOR_CA_FILE), requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.2',
}, async (req, res) => {
  const reply = (status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };
  if (!req.socket.authorized || req.socket.getPeerCertificate().fingerprint256?.replace(/:/g, '').toLowerCase() !== fingerprint) return reply(403, { error: 'Client certificate is not authorized' });
  if (req.method !== 'POST' || !['/v1/check', '/v1/apply', '/v1/remove', '/v1/health'].includes(req.url)) return reply(404, { error: 'Not found' });
  try {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 16384) return reply(413, { error: 'Request too large' }); }
    const data = JSON.parse(body || '{}');
    const action = { '/v1/check': 'check', '/v1/apply': 'apply', '/v1/remove': 'remove', '/v1/health': 'health' }[req.url];
    reply(200, await connector[action](data));
  } catch (e) {
    // Never log request bodies, NPM auth responses, certificate metadata or app HTML.
    if (!(e instanceof PublicationError)) console.error('Connector operation failed:', e.name);
    reply(e.statusCode || 502, { error: e instanceof PublicationError ? e.message : 'Connector operation failed; inspect its configuration',
      ...(['dns','app'].includes(e.stage)?{stage:e.stage}:{}) });
  }
});
server.requestTimeout = 200000; server.headersTimeout = 15000;
server.listen(Number(process.env.CONNECTOR_PORT || 9445), process.env.CONNECTOR_HOST || '10.10.10.10');
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => process.exit(0)));
