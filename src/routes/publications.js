import { db, audit } from '../db.js';
import { publications, webSettings, saveWebSettings } from '../publications.js';
import { PublicationError } from '../publication-rules.js';
import { candidatePrivateAddresses } from '../publication-destination.js';
import { pve, locateGuest, guestPath } from '../pve.js';

const limited = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };
export async function customerPublications(app) {
  app.addHook('preHandler', app.authenticate);
  app.get('/api/vms/:vmid/publications', async (req) => publications.list(req, Number(req.params.vmid)));
  app.post('/api/vms/:vmid/publications', limited, async (req, reply) => reply.code(201).send(publications.create(req, Number(req.params.vmid), req.body)));
  app.get('/api/publications/:id', async (req) => publications.detail(req, req.params.id));
  app.patch('/api/publications/:id', limited, async (req) => publications.edit(req, req.params.id, req.body));
  app.post('/api/publications/:id/verify', limited, async (req) => publications.verify(req, req.params.id));
  app.post('/api/publications/:id/verify/:stage', limited, async (req) => publications.verify(req, req.params.id,req.params.stage,req.body?.revision));
  app.post('/api/publications/:id/submit', limited, async (req) => publications.submit(req, req.params.id,req.body?.revision));
  for (const action of ['disable', 'reactivate', 'retire', 'retry']) {
    app.post(`/api/publications/:id/${action}`, limited, async (req) => publications.action(req, req.params.id, action));
  }
}
export async function adminPublications(app) {
  app.addHook('preHandler', app.requireAdmin);
  app.get('/api/admin/vms/:vmid/publications/addresses', limited, async(req)=>{
    const vmid=Number(req.params.vmid);
    if(!db.prepare("SELECT 1 FROM vms WHERE vmid=? AND state='ready'").get(vmid))throw new PublicationError(404,'Server not found');
    try{
      const guest=await locateGuest(vmid);
      if(guest.type!=='qemu'||guest.status!=='running')return {addresses:[],source:'guest-agent',reason:'not_running_qemu'};
      const addresses=candidatePrivateAddresses(await pve.getWithTimeout(`${guestPath(guest)}/agent/network-get-interfaces`,5000));
      return {addresses,source:'guest-agent',checkedAt:new Date().toISOString(),reason:addresses.length?null:'no_private_address'};
    }catch{return {addresses:[],source:'guest-agent',reason:'agent_unavailable'};}
  });
  app.get('/api/admin/publications', async (req) => publications.all(req));
  app.get('/api/admin/publications/:id', async (req) => publications.detail(req, req.params.id, true));
  app.post('/api/admin/publications/:id/decision', limited, async (req) => publications.decide(req, req.params.id, req.body));
  for (const action of ['disable', 'retire', 'retry', 'resend']) {
    app.post(`/api/admin/publications/:id/${action}`, limited, async (req) => publications.action(req, req.params.id, action, true));
  }
  app.get('/api/admin/vms/:vmid/publications/settings', async (req) => {
    const vmid = Number(req.params.vmid);
    if (!db.prepare('SELECT 1 FROM vms WHERE vmid=?').get(vmid)) throw new PublicationError(404, 'Server not found');
    return webSettings(vmid);
  });
  app.put('/api/admin/vms/:vmid/publications/settings', async (req) => {
    const result = saveWebSettings(Number(req.params.vmid), req.body);
    audit(req, Number(req.params.vmid), 'admin_web_settings', { enabled: result.enabled, address: result.address, quota: result.quota });
    return result;
  });
}
