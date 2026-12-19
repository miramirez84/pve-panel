import { isIP } from 'node:net';
import { allowedAddress, reject } from './publication-rules.js';

// Administration authorizes a literal private address per VPS in SQLite.
// Only the pinned mTLS backend delegates this envelope; never a customer.
export function privatePublicationAddress(address) {
  if (typeof address!=='string' || isIP(address) !== 4) return false;
  const [a,b] = address.split('.').map(Number);
  if (!(a===10 || a===172&&b>=16&&b<=31 || a===192&&b===168)) return false;
  return !(process.env.PUBLICATION_PROTECTED_ADDRESSES||'').split(',').map(s=>s.trim()).includes(address);
}
export function candidatePrivateAddresses(data) {
  const seen=new Set(), addresses=[];
  for(const iface of Array.isArray(data?.result)?data.result:[]){
    if(!iface || iface.name==='lo')continue;
    for(const item of Array.isArray(iface['ip-addresses'])?iface['ip-addresses']:[]){
      const address=item?.['ip-address'];
      if(item?.['ip-address-type']!=='ipv4' || !privatePublicationAddress(address) || seen.has(address))continue;
      seen.add(address);addresses.push({address,interface:typeof iface.name==='string'?iface.name:''});
    }
  }
  return addresses;
}
export function destinationAuthorization(publication, settings) {
  const issuedAt=Date.now();
  return { vmid:publication.vmid, ownerId:publication.user_id, publicationId:publication.id,
    revision:publication.revision, address:settings.address, issuedAt, expiresAt:issuedAt+90000 };
}
// Invoked behind the connector's pinned client-certificate mTLS boundary.
export function assertAuthorizedDestination(data, now=Date.now()) {
  const grant=data?.destinationAuthorization;
  if (!grant) {
    // Rollout compatibility only. Production requires delegated authorization.
    if (process.env.PUBLICATION_DESTINATION_AUTH_REQUIRED!=='true' && typeof data?.address==='string' && allowedAddress(data.address)) return;
    reject('Destination authorization is required',403);
  }
  const keys=['vmid','ownerId','publicationId','revision','address','issuedAt','expiresAt'];
  if (typeof grant!=='object' || Array.isArray(grant) || Object.keys(grant).length!==keys.length || keys.some(k=>!Object.hasOwn(grant,k))
    || ![grant.vmid,grant.ownerId,grant.revision].every(n=>Number.isSafeInteger(n)&&n>0)
    || grant.publicationId!==data.id || grant.revision!==data.revision || grant.address!==data.address
    || !privatePublicationAddress(grant.address) || grant.address===process.env.CONNECTOR_HOST
    || !Number.isSafeInteger(grant.issuedAt) || !Number.isSafeInteger(grant.expiresAt)
    || grant.issuedAt>now+5000 || grant.expiresAt<=now || grant.expiresAt<=grant.issuedAt || grant.expiresAt-grant.issuedAt>90000) {
    reject('Invalid or expired destination authorization',403);
  }
}
