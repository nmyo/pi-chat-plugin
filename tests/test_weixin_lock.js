'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn,spawnSync}=require('node:child_process');
const lockModule=path.resolve(__dirname,'../bridges/weixin-lock.js');
function run(dir) {return spawnSync(process.execPath,['-e',`const {acquire}=require(${JSON.stringify(lockModule)}); const release=acquire(process.argv[1]); if(process.argv[2]) release();`,dir,'release'],{encoding:'utf8'});}
test('recovers a dead process lock, without allowing a live owner',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wx-lock-'));
 const lock=path.join(dir,'bridge.lock');
 fs.writeFileSync(lock,'999999999');
 assert.equal(run(dir).status,0,'dead owner must be recovered');
 fs.writeFileSync(lock,String(process.pid));
 assert.notEqual(run(dir).status,0,'live owner must remain protected');
 assert.equal(fs.readFileSync(lock,'utf8'),String(process.pid));
});
test('simultaneous contenders admit only one and killed owner is recoverable',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wx-lock-race-'));
 const script=`const release=require(${JSON.stringify(lockModule)}).acquire(process.argv[1]); console.log('locked'); setInterval(()=>{},1000);`;
 const start=()=>spawn(process.execPath,['-e',script,dir],{stdio:['ignore','pipe','pipe']});
 const children=[start(),start()];
 const results=await Promise.all(children.map(p=>new Promise(resolve=>{
  p.stdout.once('data',()=>resolve('locked')); p.once('exit',()=>resolve('failed'));
 })));
 assert.deepEqual(results.sort(),['failed','locked']);
 const winner=children.find(p=>p.exitCode===null);
 winner.kill('SIGKILL'); await new Promise(resolve=>winner.once('exit',resolve));
 assert.equal(run(dir).status,0,'kernel releases recovery guard when owner dies');
});
test('incomplete or untrusted locks fail closed',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wx-lock-'));
 fs.writeFileSync(path.join(dir,'bridge.lock'),'');
 assert.notEqual(run(dir).status,0);
});
