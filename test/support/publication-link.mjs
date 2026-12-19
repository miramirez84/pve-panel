// Real mTLS transport with a deterministic connector substitute. No external VM or NPM.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { execFileSync } from 'node:child_process';

export async function publicationLink() {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'publication-mtls-'));
  const key=path.join(dir,'test.key'), cert=path.join(dir,'test.crt');
  const openssl=process.env.OPENSSL_BIN || (process.platform==='win32'?'C:/Program Files/Git/usr/bin/openssl.exe':'openssl');
  try {
    execFileSync(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
      '-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-addext','extendedKeyUsage=serverAuth,clientAuth','-keyout',key,'-out',cert],{stdio:'ignore'});
    const calls=[];
    let checkError=null;
    const server=https.createServer({key:fs.readFileSync(key),cert:fs.readFileSync(cert),ca:fs.readFileSync(cert),requestCert:true,rejectUnauthorized:true},async(req,res)=>{
      let body='';for await(const chunk of req)body+=chunk;
      const data=JSON.parse(body||'{}');calls.push({path:req.url,data,authorized:req.socket.authorized});
      if(req.url==='/v1/check'&&checkError){res.writeHead(checkError.status,{'content-type':'application/json'});res.end(JSON.stringify({error:checkError.message,stage:checkError.stage}));return;}
      const result=req.url==='/v1/check'?(data.stage==='dns'?{dnsValid:true}:{httpStatus:404}):req.url==='/v1/apply'?{online:true,revision:data.revision}:{disabled:true,retired:data.retire};
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(result));
    });
    await new Promise((r)=>server.listen(0,'127.0.0.1',r));
    return {calls,setCheckError(error){checkError=error;},env:{PUBLICATIONS_ENABLED:'true',PUBLICATION_SUBNETS:'10.100.2.0/24',PUBLICATION_CONNECTOR_URL:`https://127.0.0.1:${server.address().port}`,
      PUBLICATION_CA_FILE:cert,PUBLICATION_CERT_FILE:cert,PUBLICATION_KEY_FILE:key},
      async close(){server.closeAllConnections();await new Promise((r)=>server.close(r));fs.rmSync(dir,{recursive:true,force:true});}};
  } catch(e) {fs.rmSync(dir,{recursive:true,force:true});throw e;}
}
