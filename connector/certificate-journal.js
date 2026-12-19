import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const namesKey = (names) => JSON.stringify([...names].sort());

// NPM 2.16 rejects custom certificate meta fields. Keep the relationship and
// creation intent locally, durably BEFORE a side effect, instead of inventing
// unsupported API fields or adopting pre-existing certificates by hostname.
export class CertificateJournal {
  constructor(file) {
    this.file=file;
    this.entries=[];
    if (file) {
      fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
      if (fs.existsSync(file)) {
        const stat=fs.lstatSync(file);
        if (stat.isSymbolicLink() || (process.platform!=='win32' && (stat.mode&0o077))) throw new Error('Unsafe certificate journal permissions');
        const state=JSON.parse(fs.readFileSync(file,'utf8'));
        if (state.version!==1 || !Array.isArray(state.entries)) throw new Error('Invalid certificate journal');
        const identities=new Set();
        for (const entry of state.entries) {
          if (!entry || typeof entry.publicationId!=='string' || !entry.publicationId || !Array.isArray(entry.domains) || !entry.domains.length
            || !entry.domains.every((name)=>typeof name==='string' && name.length>0) || !Array.isArray(entry.baselineIds)
            || !entry.baselineIds.every((id)=>Number.isInteger(id)&&id>0) || !(entry.certificateId===null || (Number.isInteger(entry.certificateId)&&entry.certificateId>0))) throw new Error('Invalid certificate journal');
          const identity=entry.publicationId+'|'+namesKey(entry.domains);
          if (identities.has(identity)) throw new Error('Invalid certificate journal');
          identities.add(identity);
        }
        this.entries=state.entries;
      }
    }
  }
  save() {
    if (!this.file) return;
    const temporary=this.file+'.'+crypto.randomUUID()+'.tmp';
    const descriptor=fs.openSync(temporary,'wx',0o600);
    try {fs.writeFileSync(descriptor,JSON.stringify({version:1,entries:this.entries}));fs.fsyncSync(descriptor);}
    finally {fs.closeSync(descriptor);}
    fs.renameSync(temporary,this.file);
    if (process.platform!=='win32') {
      const directory=fs.openSync(path.dirname(this.file),'r');
      try {fs.fsyncSync(directory);}finally{fs.closeSync(directory);}
    }
  }
  records(publicationId) {return structuredClone(this.entries.filter((entry)=>entry.publicationId===publicationId));}
  begin(publicationId,domains,baselineIds) {
    if (this.entries.some((entry)=>entry.publicationId===publicationId && namesKey(entry.domains)===namesKey(domains))) throw new Error('Certificate intent already exists');
    this.entries.push({publicationId,domains:[...domains],baselineIds:[...baselineIds],certificateId:null});this.save();
  }
  acknowledge(publicationId,domains,certificateId) {
    const entry=this.entries.find((item)=>item.publicationId===publicationId && namesKey(item.domains)===namesKey(domains));
    if (!entry || !Number.isInteger(certificateId) || certificateId<1 || (entry.certificateId && entry.certificateId!==certificateId)
      || this.entries.some((item)=>item.publicationId!==publicationId && item.certificateId===certificateId)) throw new Error('Conflicting certificate acknowledgement');
    entry.certificateId=certificateId;this.save();
  }
  forget(publicationId,domains) {
    this.entries=this.entries.filter((entry)=>entry.publicationId!==publicationId || namesKey(entry.domains)!==namesKey(domains));this.save();
  }
}
