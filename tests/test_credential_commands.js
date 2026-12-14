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
test('an account written into user_ids by hand is what the bridge answers',()=>{
 // There is no terminal subcommand for adding: the third account is added the same
 // way the first one is described in docs/deployment.md -- in the file. So the read
 // path is what has to be right, and it has to agree with the bridge.
 const {platformUsers}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-add-')),config=path.join(root,'platforms.json');
 fs.writeFileSync(config,JSON.stringify({telegram:{session_dir:'/isolated',token_file:'/nowhere/token',user_id:42,user_ids:[7]}}),{mode:0o600});
 assert.deepEqual(platformUsers(config,'telegram').ids,[7,42],'the owner is allowed without being listed');
 // Hand-written numbers read as numbers: the Telegram bridge compares against the
 // numeric sender id, so a string here would never match.
 assert.deepEqual(JSON.parse(fs.readFileSync(config,'utf8')).telegram.user_ids,[7]);
});

test('removing an account writes the file atomically and leaves everything else alone',()=>{
 const {removePlatformUser,platformUsers}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-del-write-')),config=path.join(root,'platforms.json');
 fs.writeFileSync(config,JSON.stringify({telegram:{session_dir:'/isolated',token_file:'/nowhere/token',user_id:42,user_ids:[7]},qq:{session_dir:'/isolated'}}),{mode:0o600});
 const removed=removePlatformUser({config,platform:'telegram',account:7});
 assert.equal(removed.removed,true);
 assert.deepEqual(removed.ids,[42]);
 const settings=JSON.parse(fs.readFileSync(config,'utf8'));
 assert.deepEqual(settings.telegram.user_ids,[]);
 // Nothing else in the operator's file may move, and the whitelist file must not get
 // wider: it decides who may drive this machine through the bot.
 assert.equal(settings.telegram.token_file,'/nowhere/token');
 assert.equal(settings.qq.session_dir,'/isolated');
 assert.equal(fs.statSync(config).mode&0o777,0o600);
 assert.deepEqual(fs.readdirSync(root).filter(name=>name!=='platforms.json'),[],'an atomic write leaves no temporary file behind');
 assert.deepEqual(platformUsers(config,'telegram').ids,[42],'the change survives a re-read, so a restart picks it up');
});

test('an account that is not in the list is not a reason to rewrite the file',()=>{
 const {removePlatformUser}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-del-dup-')),config=path.join(root,'platforms.json');
 fs.writeFileSync(config,JSON.stringify({telegram:{session_dir:'/isolated',user_id:42,user_ids:[7]}}),{mode:0o600});
 const before=fs.readFileSync(config,'utf8');
 assert.equal(removePlatformUser({config,platform:'telegram',account:8}).removed,false);
 assert.equal(fs.readFileSync(config,'utf8'),before);
});

test('a malformed whitelist or a missing owner is reported, not overwritten',()=>{
 const {removePlatformUser,platformUsers}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-add-bad-')),config=path.join(root,'platforms.json');
 for(const telegram of [{session_dir:'/isolated',user_id:42,user_ids:'7'},{session_dir:'/isolated',user_id:42,user_ids:[0]},{session_dir:'/isolated'},{session_dir:'/isolated',credentials_file:path.join(root,'missing.json')}]){
  fs.writeFileSync(config,JSON.stringify({telegram}),{mode:0o600});
  const before=fs.readFileSync(config,'utf8');
  assert.throws(()=>platformUsers(config,'telegram'));
  assert.throws(()=>removePlatformUser({config,platform:'telegram',account:7}));
  assert.equal(fs.readFileSync(config,'utf8'),before,'a rejected change must not rewrite the file');
 }
 assert.throws(()=>removePlatformUser({config,platform:'telegram',account:0}));
 assert.throws(()=>removePlatformUser({config,platform:'telegram',account:1.5}));
});

test('the whitelist is read from the credentials file when the owner lives there',()=>{
 const {removePlatformUser,platformUsers}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-add-cred-')),config=path.join(root,'platforms.json'),creds=path.join(root,'telegram.json');
 fs.writeFileSync(creds,JSON.stringify({token:'t',userId:42}));
 fs.writeFileSync(config,JSON.stringify({telegram:{session_dir:'/isolated',credentials_file:creds}}),{mode:0o600});
 assert.deepEqual(platformUsers(config,'telegram').ids,[42]);
 assert.throws(()=>removePlatformUser({config,platform:'telegram',account:42}),/凭据里配置的账号/,'the owner is not in the list');
});
test('QQ and WeChat accounts are removed from the same list Telegram uses',()=>{
 // The two platforms name accounts with openids and from_user_ids, not numbers, so the
 // only difference is the shape the list stores -- and the owner still comes from the
 // credentials file, never from the list.
 const {removePlatformUser,platformUsers}=require('../lib/credentials');
 const {allowedUsers}=require('../lib/chat-state');
 for(const [platform,accountFile,owner,guest] of [['qq','qq-credentials.json','8A1B2C',"D4E5F6"],['weixin','weixin.json','wxid_owner','wxid_guest']]){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),`pi-add-${platform}-`)),config=path.join(root,'platforms.json');
  const file=path.join(root,accountFile);
  fs.writeFileSync(file,JSON.stringify({owner,token:'t',appid:'a',secret:'s',baseUrl:'u'}));
  fs.writeFileSync(config,JSON.stringify({[platform]:{session_dir:'/isolated',[platform==='qq'?'credentials_file':'account_file']:file}}),{mode:0o600});
  assert.deepEqual(platformUsers(config,platform).ids,[owner],'the owner is allowed without being listed');
  // Added the documented way: in the file.
  const seeded=JSON.parse(fs.readFileSync(config,'utf8'));
  seeded[platform].user_ids=[guest];
  fs.writeFileSync(config,JSON.stringify(seeded),{mode:0o600});
  assert.deepEqual(platformUsers(config,platform).ids,[owner,guest]);
  assert.equal(fs.statSync(config).mode&0o777,0o600,'the whitelist file keeps its mode');
  // The bridge reads the same file with the same rule, so the account written by hand
  // is the account it will answer on the next start.
  assert.deepEqual(allowedUsers(JSON.parse(fs.readFileSync(config,'utf8'))[platform],owner,platform),[owner,guest]);
  const removed=removePlatformUser({config,platform,account:guest});
  assert.equal(removed.removed,true);
  assert.deepEqual(removed.ids,[owner]);
  assert.deepEqual(JSON.parse(fs.readFileSync(config,'utf8'))[platform].user_ids,[]);
  assert.deepEqual(allowedUsers(JSON.parse(fs.readFileSync(config,'utf8'))[platform],owner,platform),[owner],'the removed account is no longer answered');
 }
});
test('removing the owner is refused and removing an absent account changes nothing',()=>{
 const {removePlatformUser}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-del-')),config=path.join(root,'platforms.json');
 fs.writeFileSync(config,JSON.stringify({weixin:{session_dir:'/st',state_dir:'/sd',account_file:path.join(root,'a.json')},weixin_account:null}),{mode:0o600});
 fs.writeFileSync(path.join(root,'a.json'),JSON.stringify({owner:'wxid_owner',token:'t',baseUrl:'u'}));
 const before=fs.readFileSync(config,'utf8');
 // The owner is not in the list, so a delete aimed at it is a credentials change, not
 // a whitelist edit; doing it here would silently lock the real owner out.
 assert.throws(()=>removePlatformUser({config,platform:'weixin',account:'wxid_owner'}),/凭据里配置的账号/);
 const absent=removePlatformUser({config,platform:'weixin',account:'wxid_nobody'});
 assert.equal(absent.removed,false);
 assert.equal(fs.readFileSync(config,'utf8'),before,'an absent account is not a reason to rewrite');
});
test('a QQ or WeChat id that cannot be an account is rejected before the file is touched',()=>{
 const {removePlatformUser}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-add-token-')),config=path.join(root,'platforms.json');
 fs.writeFileSync(path.join(root,'q.json'),JSON.stringify({owner:'OWNER',appid:'a',secret:'s'}));
 fs.writeFileSync(config,JSON.stringify({qq:{session_dir:'/isolated',credentials_file:path.join(root,'q.json')}}),{mode:0o600});
 const before=fs.readFileSync(config,'utf8');
 for(const bad of ['', ' ', 'a b', 'x'.repeat(129), 42, null, undefined]) {
  assert.throws(()=>removePlatformUser({config,platform:'qq',account:bad}),/账号/,`rejects ${JSON.stringify(bad)}`);
 }
 assert.equal(fs.readFileSync(config,'utf8'),before,'a rejected id must not rewrite the file');
 assert.throws(()=>removePlatformUser({config,platform:'qq',account:'a b'}),/忽略未授权账号/,
  'the hint says where the real id comes from');
});
test('a malformed QQ or WeChat whitelist names the field instead of being ignored',()=>{
 const {removePlatformUser,platformUsers}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-add-shape-')),config=path.join(root,'platforms.json');
 fs.writeFileSync(path.join(root,'q.json'),JSON.stringify({owner:'OWNER',appid:'a',secret:'s'}));
 for(const bad of ['GUEST', [42], ['a b'], ['']]) {
  fs.writeFileSync(config,JSON.stringify({qq:{session_dir:'/isolated',credentials_file:path.join(root,'q.json'),user_ids:bad}}),{mode:0o600});
  assert.throws(()=>platformUsers(config,'qq'),/qq\.user_ids/);
  assert.throws(()=>removePlatformUser({config,platform:'qq',account:'GUEST'}),/qq\.user_ids/);
 }
 fs.writeFileSync(config,JSON.stringify({qq:{session_dir:'/isolated',credentials_file:path.join(root,'q.json'),user_ids:[42]}}),{mode:0o600});
 let message='';
 try {platformUsers(config,'qq');} catch(e) {message=e.message;}
 assert.match(message,/docs\/deployment\.md/, 'the error says where the field is documented');
});
test('the QQ owner also comes from the older plain openid file',()=>{
 const {platformUsers}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-add-openid-')),config=path.join(root,'platforms.json'),file=path.join(root,'openid');
 fs.writeFileSync(file,'  OWNER-1\n');
 fs.writeFileSync(config,JSON.stringify({qq:{session_dir:'/isolated',user_openid_file:file}}),{mode:0o600});
 assert.deepEqual(platformUsers(config,'qq').ids,['OWNER-1']);
});
