'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {credentialDirectory}=require('../lib/credentials');
test('creates private credential directory under Pi agent directory',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-credentials-'));
 const dir=credentialDirectory(root);
 assert.equal(dir,path.join(root,'chat-bridge','credentials'));
 assert.equal(fs.statSync(dir).mode&0o777,0o700);
});
test('does not accept a symlink in the credentials path',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-credentials-'));
 const target=fs.mkdtempSync(path.join(os.tmpdir(),'pi-credentials-target-'));
 fs.symlinkSync(target,path.join(root,'chat-bridge'));
 assert.throws(()=>credentialDirectory(root));
});
