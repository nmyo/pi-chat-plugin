'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {validateCredentialPath}=require('../lib/credentials');
test('bridge rejects outside files and symlinks but accepts private managed files',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-paths-'));
 const dir=require('../lib/credentials').credentialDirectory(root);
 const good=path.join(dir,'account'); fs.writeFileSync(good,'x',{mode:0o600});
 assert.equal(validateCredentialPath(root,good),good);
 assert.throws(()=>validateCredentialPath(root,path.dirname(good)+'/nested/../'+path.basename(good)));
 const outside=path.join(root,'outside'); fs.writeFileSync(outside,'x',{mode:0o600});
 assert.throws(()=>validateCredentialPath(root,outside));
 const link=path.join(dir,'link'); fs.symlinkSync(good,link);
 assert.throws(()=>validateCredentialPath(root,link));
 fs.chmodSync(good,0o644); assert.throws(()=>validateCredentialPath(root,good));
});
