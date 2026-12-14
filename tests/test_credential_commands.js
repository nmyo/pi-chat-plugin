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
 assert.ok(result.qq.credentials_file.startsWith(path.join(root,'chat-bridge','credentials')+path.sep));
 assert.equal(fs.statSync(result.qq.credentials_file).mode&0o777,0o600);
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
 assert.equal(after.credentials_file,before.credentials_file);
 assert.deepEqual(JSON.parse(fs.readFileSync(after.credentials_file)),{appid:'new-one',secret:'new-two',owner:'new-three'});
 assert.equal(fs.readdirSync(path.dirname(after.credentials_file)).length,1);
});
test('Telegram update atomically replaces its existing credential file',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-tg-overwrite-')),config=path.join(root,'platforms.json');
 fs.writeFileSync(config,JSON.stringify({telegram:{session_dir:'/isolated'}}));
 saveCredentials({agentDir:root,config,platform:'telegram',values:{token:'old',userId:'42'}});
 const file=JSON.parse(fs.readFileSync(config)).telegram.credentials_file;
 saveCredentials({agentDir:root,config,platform:'telegram',values:{token:'new',userId:'42'}});
 assert.equal(JSON.parse(fs.readFileSync(config)).telegram.credentials_file,file);
 assert.deepEqual(JSON.parse(fs.readFileSync(file)),{token:'new',userId:42});
 assert.equal(fs.readdirSync(path.dirname(file)).length,1);
});
test('Telegram token and owner change together without old credential copies',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-tg-owner-')),config=path.join(root,'platforms.json');
 fs.writeFileSync(config,JSON.stringify({telegram:{session_dir:'/isolated'}}));
 saveCredentials({agentDir:root,config,platform:'telegram',values:{token:'old',userId:'42'}});
 const old=JSON.parse(fs.readFileSync(config)).telegram.credentials_file;
 saveCredentials({agentDir:root,config,platform:'telegram',values:{token:'new',userId:'43'}});
 const settings=JSON.parse(fs.readFileSync(config)).telegram;
 assert.equal(settings.credentials_file,old);
 assert.deepEqual(JSON.parse(fs.readFileSync(old)),{token:'new',userId:43});
 assert.equal(fs.readdirSync(path.dirname(old)).length,1);
});
test('migration removes replaced legacy files only after config switches',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-migrate-')),config=path.join(root,'platforms.json');
 const dir=require('../lib/credentials').credentialDirectory(root);
 const old=['qq-appid','qq-secret','qq-owner'].map(n=>path.join(dir,n));
 old.forEach(f=>fs.writeFileSync(f,'old',{mode:0o600}));
 fs.writeFileSync(config,JSON.stringify({qq:{session_dir:'/isolated',appid_file:old[0],secret_file:old[1],user_openid_file:old[2]}}));
 saveCredentials({agentDir:root,config,platform:'qq',values:{appid:'new',secret:'new',owner:'new'}});
 const settings=JSON.parse(fs.readFileSync(config)).qq;
 assert.ok(settings.credentials_file); assert.equal(settings.appid_file,undefined);
 old.forEach(f=>assert.equal(fs.existsSync(f),false));
});
test('migration preserves files referenced by another platform or outside managed directory',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-migrate-ref-')),config=path.join(root,'platforms.json');
 const dir=require('../lib/credentials').credentialDirectory(root), shared=path.join(dir,'shared'), external=path.join(root,'external');
 fs.writeFileSync(shared,'old',{mode:0o600}); fs.writeFileSync(external,'old',{mode:0o600});
 fs.writeFileSync(config,JSON.stringify({qq:{session_dir:'/isolated',appid_file:shared,secret_file:external,user_openid_file:shared},telegram:{token_file:shared}}));
 saveCredentials({agentDir:root,config,platform:'qq',values:{appid:'new',secret:'new',owner:'new'}});
 assert.ok(fs.existsSync(shared)); assert.ok(fs.existsSync(external));
});
test('failed config switch preserves old credentials and leaves no new secret files',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-failure-')),config=path.join(root,'platforms.json');
 const dir=require('../lib/credentials').credentialDirectory(root), old=path.join(dir,'legacy');
 fs.writeFileSync(old,'old',{mode:0o600});
 const original=JSON.stringify({telegram:{session_dir:'/isolated',token_file:old,user_id:42}}); fs.writeFileSync(config,original);
 const rename=fs.renameSync;
 try {
  fs.renameSync=(from,to)=>{if(to===config) throw Object.assign(Error('injected'),{code:'EIO'}); return rename(from,to);};
  assert.throws(()=>saveCredentials({agentDir:root,config,platform:'telegram',values:{token:'new',userId:'43'}}),/injected/);
 } finally {fs.renameSync=rename;}
 assert.equal(fs.readFileSync(config,'utf8'),original); assert.equal(fs.readFileSync(old,'utf8'),'old');
 assert.deepEqual(fs.readdirSync(dir),['legacy']);
 assert.deepEqual(fs.readdirSync(root).sort(),['chat-bridge','platforms.json']);
});
test('Telegram rejects user IDs outside the safe positive integer range',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-invalid-id-')),config=path.join(root,'platforms.json');
 fs.writeFileSync(config,JSON.stringify({telegram:{session_dir:'/isolated'}}));
 for (const userId of ['0','9007199254740992','9'.repeat(400)]) {
  assert.throws(()=>saveCredentials({agentDir:root,config,platform:'telegram',values:{token:'token',userId}}));
 }
 assert.equal(JSON.parse(fs.readFileSync(config)).telegram.credentials_file,undefined);
});
test('failed legacy cleanup keeps new configuration usable and reports the failure',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-cleanup-fail-')),config=path.join(root,'platforms.json');
 const dir=require('../lib/credentials').credentialDirectory(root),old=path.join(dir,'old-token');
 fs.writeFileSync(old,'old',{mode:0o600});
 fs.writeFileSync(config,JSON.stringify({telegram:{session_dir:'/isolated',token_file:old,user_id:42}}));
 const unlink=fs.unlinkSync;
 try {fs.unlinkSync=(file)=>{if(file===old) throw Object.assign(Error('cleanup failed'),{code:'EACCES'});return unlink(file);};
  assert.throws(()=>saveCredentials({agentDir:root,config,platform:'telegram',values:{token:'new',userId:'43'}}),/cleanup failed/);
 } finally {fs.unlinkSync=unlink;}
 const cfg=JSON.parse(fs.readFileSync(config)).telegram;
 assert.deepEqual(JSON.parse(fs.readFileSync(cfg.credentials_file)),{token:'new',userId:43});
 assert.equal(fs.readFileSync(old,'utf8'),'old');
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
test('adding an allowed Telegram account writes it to the config the bridge reads',()=>{
 const {addTelegramUser,telegramUsers}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-add-')),config=path.join(root,'platforms.json');
 fs.writeFileSync(config,JSON.stringify({telegram:{session_dir:'/isolated',token_file:'/nowhere/token',user_id:42},qq:{session_dir:'/isolated'}}),{mode:0o600});
 assert.deepEqual(telegramUsers(config).ids,[42],'the owner is allowed without being listed');
 const result=addTelegramUser({config,account:7});
 assert.equal(result.added,true);
 assert.deepEqual(result.ids,[7,42]);
 const settings=JSON.parse(fs.readFileSync(config,'utf8'));
 assert.deepEqual(settings.telegram.user_ids,[7]);
 // Nothing else in the operator's file may move, and the whitelist file must not get
 // wider: it decides who may drive this machine through the bot.
 assert.equal(settings.telegram.token_file,'/nowhere/token');
 assert.equal(settings.qq.session_dir,'/isolated');
 assert.equal(fs.statSync(config).mode&0o777,0o600);
 assert.deepEqual(fs.readdirSync(root).filter(name=>name!=='platforms.json'),[],'an atomic write leaves no temporary file behind');
 assert.deepEqual(telegramUsers(config).ids,[7,42],'the change survives a re-read, so a restart picks it up');
});
test('adding the owner or an existing account is a no-op',()=>{
 const {addTelegramUser}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-add-dup-')),config=path.join(root,'platforms.json');
 fs.writeFileSync(config,JSON.stringify({telegram:{session_dir:'/isolated',user_id:42,user_ids:[7]}}),{mode:0o600});
 const before=fs.readFileSync(config,'utf8');
 assert.equal(addTelegramUser({config,account:7}).added,false);
 assert.equal(addTelegramUser({config,account:42}).added,false);
 assert.equal(fs.readFileSync(config,'utf8'),before);
});
test('a malformed whitelist or a missing owner is reported, not overwritten',()=>{
 const {addTelegramUser,telegramUsers}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-add-bad-')),config=path.join(root,'platforms.json');
 for(const telegram of [{session_dir:'/isolated',user_id:42,user_ids:'7'},{session_dir:'/isolated',user_id:42,user_ids:[0]},{session_dir:'/isolated'},{session_dir:'/isolated',credentials_file:path.join(root,'missing.json')}]){
  fs.writeFileSync(config,JSON.stringify({telegram}),{mode:0o600});
  const before=fs.readFileSync(config,'utf8');
  assert.throws(()=>telegramUsers(config));
  assert.throws(()=>addTelegramUser({config,account:7}));
  assert.equal(fs.readFileSync(config,'utf8'),before,'a rejected add must not rewrite the file');
 }
 assert.throws(()=>addTelegramUser({config,account:0}));
 assert.throws(()=>addTelegramUser({config,account:1.5}));
});
test('the whitelist is read from the credentials file when the owner lives there',()=>{
 const {addTelegramUser,telegramUsers}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-add-cred-')),config=path.join(root,'platforms.json'),creds=path.join(root,'telegram.json');
 fs.writeFileSync(creds,JSON.stringify({token:'t',userId:42}));
 fs.writeFileSync(config,JSON.stringify({telegram:{session_dir:'/isolated',credentials_file:creds}}),{mode:0o600});
 assert.deepEqual(telegramUsers(config).ids,[42]);
 assert.deepEqual(addTelegramUser({config,account:7}).ids,[7,42]);
 assert.deepEqual(JSON.parse(fs.readFileSync(config,'utf8')).telegram.user_ids,[7]);
});
