'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {saveCredentials}=require('../lib/credentials');
test('QQ credentials are written privately under Pi and config points at them',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-creds-')),config=path.join(root,'platforms.json');
 fs.writeFileSync(config,JSON.stringify({qq:{session_dir:'/isolated'}}));
 saveCredentials({agentDir:root,config,platform:'qq',values:{appid:'app',secret:'secret',owner:'owner'}});
 const result=JSON.parse(fs.readFileSync(config));
 for(const key of ['appid_file','secret_file','user_openid_file']) {assert.ok(result.qq[key].startsWith(path.join(root,'chat-bridge','credentials')+path.sep));assert.equal(fs.statSync(result.qq[key]).mode&0o777,0o600);}
 assert.ok(!fs.readFileSync(config,'utf8').includes('secret-secret'));
});
test('updating credentials replaces the configured file without leaving old copies',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-overwrite-')),config=path.join(root,'platforms.json');
 fs.writeFileSync(config,JSON.stringify({qq:{session_dir:'/isolated'}}));
 const values={appid:'one',secret:'two',owner:'three'};
 saveCredentials({agentDir:root,config,platform:'qq',values});
 const before=JSON.parse(fs.readFileSync(config)).qq;
 saveCredentials({agentDir:root,config,platform:'qq',values:{appid:'new-one',secret:'new-two',owner:'new-three'}});
 const after=JSON.parse(fs.readFileSync(config)).qq;
 assert.equal(after.appid_file,before.appid_file);
 assert.equal(fs.readFileSync(after.secret_file,'utf8'),'new-two');
 assert.equal(fs.readdirSync(path.dirname(after.secret_file)).length,3);
});
test('wechat configuration is checked before scanning',()=>{
 const {preflightWeixin}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-creds-')),config=path.join(root,'platforms.json');fs.writeFileSync(config,'{}');
 assert.throws(()=>preflightWeixin({agentDir:root,config}),/会话和状态/);
});
test('invalid Telegram input leaves existing configuration untouched',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-creds-')),config=path.join(root,'platforms.json');fs.writeFileSync(config,'{}');
 assert.throws(()=>saveCredentials({agentDir:root,config,platform:'telegram',values:{token:'',userId:'bad'}}));
 assert.equal(fs.readFileSync(config,'utf8'),'{}');
});
