import fs from 'node:fs';
import https from 'node:https';
import { PublicationError } from './publication-rules.js';

export function connectorConfigured() {
  return !!(process.env.PUBLICATION_CONNECTOR_URL && process.env.PUBLICATION_CA_FILE
    && process.env.PUBLICATION_CERT_FILE && process.env.PUBLICATION_KEY_FILE);
}
export function connectorRequest(path, data) {
  if (!connectorConfigured()) throw new PublicationError(503, 'Publication connector is not configured');
  const url = new URL(path, process.env.PUBLICATION_CONNECTOR_URL);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid connector URL');
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(data);
    const req = https.request(url, { method: 'POST',
      signal: AbortSignal.timeout(180000),
      ca: fs.readFileSync(process.env.PUBLICATION_CA_FILE),
      cert: fs.readFileSync(process.env.PUBLICATION_CERT_FILE), key: fs.readFileSync(process.env.PUBLICATION_KEY_FILE),
      rejectUnauthorized: true, minVersion: 'TLSv1.2',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; if (text.length > 65536) res.destroy(); });
      res.on('end', () => {
        try {
          const result = JSON.parse(text);
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const status=[400,409,422,429,503].includes(res.statusCode)?res.statusCode:502;
            const error=new PublicationError(status,result.error || 'Publication connector rejected the operation');
            if(['dns','app'].includes(result.stage))error.stage=result.stage;
            return reject(error);
          }
          resolve(result);
        } catch { reject(new PublicationError(502, 'Invalid publication connector response')); }
      });
      res.on('error', () => reject(new PublicationError(502, 'Publication connector response interrupted')));
    });
    req.setTimeout(180000, () => req.destroy());
    req.on('error', () => reject(new PublicationError(502, 'Publication connector unavailable; retry after checking its status')));
    req.end(body);
  });
}
