// Runs entirely in a disposable GitHub-hosted Linux runner. Never publishes images.
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
const root=process.cwd();
const sha=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
const version=JSON.parse(fs.readFileSync('package.json','utf8')).version;
const suffix=sha.slice(0,12)+'-'+process.pid;
const candidate='egeek-validation:'+suffix;
const baseline='egeek-baseline:'+suffix;
const volume='egeek-validation-'+suffix;
const container='egeek-validation-'+suffix;
const work=fs.mkdtempSync(path.join(os.tmpdir(),'egeek-docker-'));
const fixture=path.join(root,'test/docker/migration-fixture.mjs');
const env={JWT_SECRET:crypto.randomBytes(32).toString('hex'),PVE_URL:'https://127.0.0.1:9',PVE_TOKEN_ID:'fixture@pve!validation',PVE_TOKEN_SECRET:'nonfunctional-test-placeholder',UPDATE_CHECK:'false',CUSTOMER_NETWORKS:'false',SETUP_CHECK_HOURS:'0'};
function run(exe,args,options={}){return execFileSync(exe,args,{stdio:options.capture?['pipe','pipe','pipe']:'inherit',encoding:'utf8',...options});}
const docker=(args,options)=>run('docker',args,options);
const isolated=['--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--tmpfs','/tmp:rw,nosuid,nodev,mode=1777',...Object.entries(env).flatMap(([k,v])=>['-e',k+'='+v])];
try{
  run('git',['archive','--format=tar','--output='+path.join(work,'baseline.tar'),'5bf6cef0508b8cce0a662cf6371cd35147e0a2f5']);
  fs.mkdirSync(path.join(work,'baseline'));
  run('tar',['-xf',path.join(work,'baseline.tar'),'-C',path.join(work,'baseline')]);
  docker(['build','--build-arg','APP_VERSION=1.12.3-egeek-preserved','-t',baseline,path.join(work,'baseline')]);
  docker(['build','--build-arg','APP_VERSION='+version,'--build-arg','GIT_SHA='+sha,'--build-arg','BUILD_DATE='+new Date().toISOString(),'-t',candidate,'.']);
  docker(['volume','create',volume]);
  for(const[image,mode]of [[baseline,'seed'],[candidate,'check'],[candidate,'check-again']]){
    docker(['run','--rm',...isolated,'--mount','type=volume,src='+volume+',dst=/app/data','--mount','type=bind,src='+fixture+',dst=/validation.mjs,readonly','--entrypoint','node',image,'--disable-warning=ExperimentalWarning','/validation.mjs',mode]);
  }
  // Fresh tmpfs database: no connection to Proxmox and no published host ports.
  docker(['run','-d','--name',container,...isolated,'--tmpfs','/app/data:rw,nosuid,nodev,uid=1000,gid=1000,mode=0700',candidate]);
  const smoke=`const assert=require('node:assert/strict');(async()=>{for(const port of [3000,3001]){const base='http://127.0.0.1:'+port;assert.equal((await fetch(base+'/healthz')).status,200);const session=await fetch(base+'/api/auth/session');assert.equal(session.status,200);assert.match(session.headers.get('cache-control'),/no-store/);assert.equal((await session.json()).authenticated,false);const html=await fetch(base+'/');assert.equal(html.status,200);assert.equal(html.headers.get('x-frame-options'),'DENY');assert.match(html.headers.get('content-security-policy'),/frame-ancestors 'none'/);assert.match(await html.text(),/20261219-1/);assert.equal((await fetch(base+'/api/'+(port===3001?'admin/users':'vms'))).status,401);}assert.equal(process.env.PANEL_VERSION,${JSON.stringify(version)});assert.equal(process.env.PANEL_COMMIT,${JSON.stringify(sha)});assert.notEqual(process.getuid(),0);console.log('Container smoke passed: both portals, sessions, CSP, auth, version, non-root');})().catch(e=>{console.error(e.message);process.exit(1)});`;
  let healthy=false;
  let lastSmokeError;
  for(let i=0;i<30;i++){
    try{docker(['exec',container,'node','-e',smoke],{capture:true});healthy=true;break;}catch(error){lastSmokeError=error;await new Promise(r=>setTimeout(r,1000));}
  }
  if(!healthy) { console.error(String(lastSmokeError?.stderr || 'Container did not become healthy')); throw new Error('Isolated image smoke checks failed'); }
  console.log('Docker validation passed: baseline migration, idempotence, integrity, isolated runtime.');
}finally{
  for(const args of [['rm','-f',container],['volume','rm',volume],['image','rm',candidate,baseline]])try{docker(args,{capture:true});}catch{/* only task-owned disposable resources */}
  const resolved=path.resolve(work);assert.ok(resolved.startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(resolved).startsWith('egeek-docker-'));fs.rmSync(resolved,{recursive:true,force:true});
}
