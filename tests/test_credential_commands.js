'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {saveCredentials,credentialDirectory:managedDir}=require('../lib/credentials');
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
test('wechat preflight accepts a config with no account yet and refuses a broken one',()=>{
 // 第一次扫码之前配置里本来就没有账号，所以“还没有账号”不是失败；失败的是已经写坏的
 // accounts，或者还在用已经被去掉的 user_ids。
 const {preflightWeixin}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-creds-')),config=path.join(root,'platforms.json');
 fs.writeFileSync(config,'{}');
 assert.ok(preflightWeixin({agentDir:root,config}).endsWith(path.join('chat-bridge','credentials')));
 fs.writeFileSync(config,JSON.stringify({weixin:{accounts:'nope'}}),{mode:0o600});
 assert.throws(()=>preflightWeixin({agentDir:root,config}),/weixin\.accounts/);
 fs.writeFileSync(config,JSON.stringify({weixin:{account_file:'/nowhere/a.json',user_ids:['wxid_x']}}),{mode:0o600});
 assert.throws(()=>preflightWeixin({agentDir:root,config}),/user_ids/);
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
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-add-cred-')),config=path.join(root,'platforms.json'),creds=path.join(managedDir(root),'telegram.json');
 fs.writeFileSync(creds,JSON.stringify({token:'t',userId:42}),{mode:0o600});
 fs.writeFileSync(config,JSON.stringify({telegram:{session_dir:'/isolated',credentials_file:creds}}),{mode:0o600});
 assert.deepEqual(platformUsers(config,'telegram',root).ids,[42]);
 fs.chmodSync(creds,0o644);
 assert.throws(()=>platformUsers(config,'telegram',root),/不安全/);
 fs.chmodSync(creds,0o600);
 assert.throws(()=>removePlatformUser({config,platform:'telegram',account:42,agentDir:root}),/凭据里配置的账号/,'the owner is not in the list');
});
test('QQ accounts are removed from the same list Telegram uses',()=>{
 // QQ names accounts with openids, not numbers, so the only difference is the shape the
 // list stores -- and the owner still comes from the credentials file, never from the
 // list. WeChat has no list at all (see the account tests below).
 const {removePlatformUser,platformUsers}=require('../lib/credentials');
 const {allowedUsers}=require('../lib/chat-state');
 for(const [platform,accountFile,owner,guest] of [['qq','qq-credentials.json','8A1B2C',"D4E5F6"]]){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),`pi-add-${platform}-`)),config=path.join(root,'platforms.json');
  const file=path.join(managedDir(root),accountFile);
  fs.writeFileSync(file,JSON.stringify({owner,token:'t',appid:'a',secret:'s',baseUrl:'u'}),{mode:0o600});
  fs.writeFileSync(config,JSON.stringify({[platform]:{session_dir:'/isolated',[platform==='qq'?'credentials_file':'account_file']:file}}),{mode:0o600});
  assert.deepEqual(platformUsers(config,platform,root).ids,[owner],'the owner is allowed without being listed');
  // Added the documented way: in the file.
  const seeded=JSON.parse(fs.readFileSync(config,'utf8'));
  seeded[platform].user_ids=[guest];
  fs.writeFileSync(config,JSON.stringify(seeded),{mode:0o600});
  assert.deepEqual(platformUsers(config,platform,root).ids,[owner,guest]);
  assert.equal(fs.statSync(config).mode&0o777,0o600,'the whitelist file keeps its mode');
  // The bridge reads the same file with the same rule, so the account written by hand
  // is the account it will answer on the next start.
  assert.deepEqual(allowedUsers(JSON.parse(fs.readFileSync(config,'utf8'))[platform],owner,platform),[owner,guest]);
  const removed=removePlatformUser({config,platform,account:guest,agentDir:root});
  assert.equal(removed.removed,true);
  assert.deepEqual(removed.ids,[owner]);
  assert.deepEqual(JSON.parse(fs.readFileSync(config,'utf8'))[platform].user_ids,[]);
  assert.deepEqual(allowedUsers(JSON.parse(fs.readFileSync(config,'utf8'))[platform],owner,platform),[owner],'the removed account is no longer answered');
 }
});
test('a scanned wechat account is appended, and the existing one keeps its directories',()=>{
 // 扫码就是加一个机器人：配置里原有的那个还是原来那个（目录不动，对话不丢），新的
 // 拿自己的会话目录和状态目录。
 const {registerWeixin,credentialDirectory}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-wx-add-')),config=path.join(root,'platforms.json'),stateDir=path.join(root,'state');
 const dir=credentialDirectory(root);
 const first=path.join(dir,'weixin-1a2b.json');
 fs.writeFileSync(first,JSON.stringify({owner:'wxid_1',token:'t',baseUrl:'u'}),{mode:0o600});
 // 没有配置过的情况：第一次扫码得到的就是第一个账号。
 fs.writeFileSync(config,'{}',{mode:0o600});
 assert.equal(registerWeixin({agentDir:root,config,file:first,stateDir}).accounts,1);
 const duplicate=path.join(dir,'duplicate.json');
 fs.copyFileSync(first,duplicate);
 assert.throws(()=>registerWeixin({agentDir:root,config,file:duplicate,stateDir}),/已绑定/);
 const one=JSON.parse(fs.readFileSync(config,'utf8')).weixin;
 assert.deepEqual(one.accounts,[{account_file:first,
  session_dir:path.join(stateDir,'weixin-sessions','weixin-1a2b'),
  state_dir:path.join(stateDir,'weixin','weixin-1a2b')}]);
 assert.equal(fs.statSync(config).mode&0o777,0o600,'the file that holds the bots keeps its mode');

 // 已经有一台的安装：原来那台留在原位，新的排在后面。
 fs.writeFileSync(config,JSON.stringify({weixin:{account_file:first,session_dir:'/keep/sessions',state_dir:'/keep/state'}}),{mode:0o600});
 const second=path.join(dir,'weixin-3c4d.json');
 fs.writeFileSync(second,JSON.stringify({owner:'wxid_2',token:'t',baseUrl:'u'}),{mode:0o600});
 assert.equal(registerWeixin({agentDir:root,config,file:second,stateDir}).accounts,2);
 const two=JSON.parse(fs.readFileSync(config,'utf8')).weixin;
 assert.deepEqual(two.accounts[0],{account_file:first,session_dir:'/keep/sessions',state_dir:'/keep/state'},
  'the legacy trio becomes the first account, with its own directories');
 assert.equal(two.account_file,undefined,'the old top-level key is not left behind to be read as a second bot');
 assert.equal(two.accounts[1].account_file,second);
 assert.equal(two.accounts[1].session_dir,path.join(stateDir,'weixin-sessions','weixin-3c4d'),'a new bot gets its own session directory');
 assert.equal(two.accounts[1].state_dir,path.join(stateDir,'weixin','weixin-3c4d'),'and its own state directory, so the two cursors cannot mix');
 assert.throws(()=>registerWeixin({agentDir:root,config,file:second,stateDir}),/已经在配置里/);
});

test('removing a wechat bot takes the account out and refuses the last one',()=>{
 const {removeWeixinAccount}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-wx-del-')),config=path.join(root,'platforms.json');
 const dir=managedDir(root),a=path.join(dir,'a.json'),b=path.join(dir,'b.json');
 fs.writeFileSync(a,JSON.stringify({owner:'wxid_a',token:'t',baseUrl:'u'}),{mode:0o600});
 fs.writeFileSync(b,JSON.stringify({owner:'wxid_b',token:'t',baseUrl:'u'}),{mode:0o600});
 fs.writeFileSync(config,JSON.stringify({weixin:{accounts:[
  {account_file:a,session_dir:'/sa',state_dir:'/da'},
  {account_file:b,session_dir:'/sb',state_dir:'/db'},
 ]}}),{mode:0o600});
 assert.equal(removeWeixinAccount({config,agentDir:root,account:'wxid_nobody'}).removed,false,'an absent account is not a reason to rewrite the file');
 const removed=removeWeixinAccount({config,agentDir:root,account:'wxid_b'});
 assert.equal(removed.removed,true);
 assert.deepEqual(removed.owners,['wxid_a']);
 assert.deepEqual(JSON.parse(fs.readFileSync(config,'utf8')).weixin.accounts.map(entry=>entry.account_file),[a],
  'the whole account goes, not just a name in a list');
 assert.throws(()=>removeWeixinAccount({config,agentDir:root,account:'wxid_a'}),/最后一个微信账号/,
  'removing the last bot leaves the service with nothing to run, so it is refused');
 assert.deepEqual(JSON.parse(fs.readFileSync(config,'utf8')).weixin.accounts.length,1);
});
test('a QQ id that cannot be an account is rejected before the file is touched',()=>{
 const {removePlatformUser}=require('../lib/credentials');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-add-token-')),config=path.join(root,'platforms.json');
 fs.writeFileSync(path.join(root,'q.json'),JSON.stringify({owner:'OWNER',appid:'a',secret:'s'}));
 fs.writeFileSync(config,JSON.stringify({qq:{session_dir:'/isolated',credentials_file:path.join(root,'q.json')}}),{mode:0o600});
 const before=fs.readFileSync(config,'utf8');
 for(const bad of ['', ' ', 'a b', 'x'.repeat(129), 42, null, undefined]) {
  assert.throws(()=>removePlatformUser({config,platform:'qq',account:bad}),/账号/,`rejects ${JSON.stringify(bad)}`);
 }
 assert.equal(fs.readFileSync(config,'utf8'),before,'a rejected id must not rewrite the file');
 assert.throws(()=>removePlatformUser({config,platform:'qq',account:'a b'}),/独立可信渠道/,
  'the hint says where the real id comes from');
});
test('a malformed QQ whitelist names the field instead of being ignored',()=>{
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
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-add-openid-')),config=path.join(root,'platforms.json'),file=path.join(managedDir(root),'openid');
 fs.writeFileSync(file,'  OWNER-1\n',{mode:0o600});
 fs.writeFileSync(config,JSON.stringify({qq:{session_dir:'/isolated',user_openid_file:file}}),{mode:0o600});
 assert.deepEqual(platformUsers(config,'qq',root).ids,['OWNER-1']);
});
