'use strict';
// Who may drive the machine through a bot is decided in the terminal, never from a
// chat message. These tests drive the same parser `/tg`, `/qq` and `/wx` use and only
// stub the two boundaries: the UI notification and the service restart.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {whitelistCommand}=require('../lib/whitelist');
const {allowedUsers}=require('../lib/chat-state');
function sandbox(platform,{owner='OWNER',userIds}={}) {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),`pi-wl-${platform}-`));
 const config=path.join(root,'platforms.json'),file=path.join(root,`${platform}-credentials.json`);
 const account={owner,...(platform==='telegram'?{token:'t',userId:Number(owner)}:{token:'t',appid:'a',secret:'s'})};
 fs.writeFileSync(file,JSON.stringify(account));
 const section={session_dir:path.join(root,'sessions'),...(platform==='telegram'?{credentials_file:file}:{}),...(platform==='qq'?{credentials_file:file}:{}),...(platform==='weixin'?{account_file:file}:{})};
 const settings={conversation:{session_dir:'/conversation'},[platform]:section};
 fs.writeFileSync(config,JSON.stringify(settings),{mode:0o600});
 if(userIds!==undefined) {
  const settings=JSON.parse(fs.readFileSync(config,'utf8'));
  settings[platform].user_ids=userIds;
  fs.writeFileSync(config,JSON.stringify(settings),{mode:0o600});
 }
 const messages=[];let restarts=0;
 const run=(args,uid=0)=>whitelistCommand({platform,parts:String(args).split(/\s+/).filter(Boolean),config,
  notify:(message,level)=>messages.push({message,level}),restart:async()=>{restarts+=1;},uid});
 return {root,config,messages,restarts:()=>restarts,run,section:()=>JSON.parse(fs.readFileSync(config,'utf8'))[platform]};
}
test('removing an account takes it out and restarts, and the bridge stops answering it',async()=>{
 const box=sandbox('qq',{owner:'OWNER',userIds:['GUEST']});
 assert.deepEqual(allowedUsers(box.section(),'OWNER','qq'),['OWNER','GUEST']);
 assert.equal(await box.run('deluser GUEST'),true);
 assert.deepEqual(box.section().user_ids,[]);
 assert.match(box.messages[0].message,/已从白名单移除：GUEST/);
 assert.equal(box.restarts(),1);
 assert.deepEqual(allowedUsers(box.section(),'OWNER','qq'),['OWNER'],'a restarted bridge no longer answers the removed account');
});

test('the configured account and unknown accounts are not deleted or written',async()=>{
 const box=sandbox('weixin',{owner:'wxid_owner',userIds:['wxid_guest']});
 const before=fs.readFileSync(box.config,'utf8');
 await box.run('deluser wxid_owner');
 assert.equal(box.restarts(),0);
 assert.equal(fs.readFileSync(box.config,'utf8'),before,'refusing must not rewrite the whitelist');
 assert.match(box.messages[0].message,/凭据里配置的账号/);
 // Refusing the configured account is a decision, not a failed write: saying
 // "名单没写成" would send the operator looking for a permissions problem.
 assert.doesNotMatch(box.messages[0].message,/没写成/);
 await box.run('deluser wxid_nobody');
 assert.equal(box.restarts(),0);
 assert.match(box.messages[1].message,/不在名单里/);
 assert.doesNotMatch(box.messages[1].message,/凭据里配置的账号/,'an absent id is not the configured one');
 assert.equal(fs.readFileSync(box.config,'utf8'),before);
});

test('there is no adduser: adding is the setup, and the command says where the account goes',async()=>{
 // Reported from use: `/wx adduser <id>` answered "凭据不能写在参数里", which named the
 // wrong thing. Adding is not a maintenance subcommand -- the account is written in
 // `user_ids`, the same file the first setup is described by -- so the command has to
 // say that instead of guessing at a secret.
 for(const box of [sandbox('weixin',{owner:'wxid_owner'}),sandbox('qq',{owner:'OWNER'}),sandbox('telegram',{owner:'42'})]) {
  const before=fs.readFileSync(box.config,'utf8');
  for(const args of ['adduser GUEST','useradd GUEST','add 7','adduser']) {
   assert.equal(await box.run(args),true,`${args} was handed to the credential prompt`);
   const message=box.messages.at(-1).message;
   assert.match(message,/^用法：/,`${args} was not answered with the usage: ${message}`);
   assert.match(message,/user_ids/,`${args} did not say where an account is added`);
   assert.match(message,/deluser/,`${args} did not name the command that does exist`);
   assert.doesNotMatch(message,/凭据不能写在参数里|请勿/,'a wrong word is not a credential problem');
  }
  assert.equal(box.restarts(),0,'a rejected command restarts nothing');
  assert.equal(fs.readFileSync(box.config,'utf8'),before,'a rejected command writes nothing');
 }
});

test('a malformed id is rejected with the place the real id can be found',async()=>{
 const box=sandbox('weixin',{owner:'wxid_owner',userIds:['wxid_guest']});
 const before=fs.readFileSync(box.config,'utf8');
 await box.run(`deluser ${'x'.repeat(129)}`);
 assert.equal(box.restarts(),0,'nothing to restart when nothing was written');
 assert.equal(fs.readFileSync(box.config,'utf8'),before);
 assert.match(box.messages[0].message,/忽略未授权账号 <id>/);
 assert.match(box.messages[0].message,/pi-weixin/);
 const tg=sandbox('telegram',{owner:'42'});
 assert.equal(await tg.run('deluser abc'),true);
 assert.match(tg.messages[0].message,/数字用户 ID/);
 assert.equal(tg.restarts(),0);
});

test('an account listed with the wrong shape is reported, not silently dropped',async()=>{
 const box=sandbox('qq',{owner:'OWNER',userIds:'GUEST'});
 const before=fs.readFileSync(box.config,'utf8');
 await box.run('deluser GUEST');
 assert.equal(box.restarts(),0);
 assert.equal(fs.readFileSync(box.config,'utf8'),before);
 assert.match(box.messages[0].message,/qq\.user_ids/);
 assert.equal(box.messages[0].level,'error');
});

test('/qq user lists the accounts and never restarts',async()=>{
 const box=sandbox('qq',{owner:'OWNER',userIds:['GUEST']});
 assert.equal(await box.run('user'),true,'the list is a subcommand of the same command');
 assert.match(box.messages[0].message,/当前名单：OWNER、GUEST/);
 assert.match(box.messages[0].message,/OWNER 是凭据里配置的账号/);
 assert.match(box.messages[0].message,/user_ids/,'the list says where an account is added');
 assert.match(box.messages[0].message,/deluser/,'the list says how an account is removed');
 assert.equal(box.restarts(),0,'reading is not a change');
 assert.equal(await box.run('user GUEST'),true,'a stray argument is refused, not ignored');
 // Anchored: the list message ends with the same usage sentence, so a message that
 // merely ends with it would pass a looser check.
 assert.match(box.messages[1].message,/^用法：\/qq user/);
 assert.equal(box.restarts(),0);
});

test('removing without an id explains the usage instead of silently listing',async()=>{
 const box=sandbox('weixin',{owner:'wxid_owner'});
 const before=fs.readFileSync(box.config,'utf8');
 for(const args of ['deluser','deluser wxid_a wxid_b']) {
  assert.equal(await box.run(args),true);
  assert.match(box.messages.at(-1).message,/^用法：\/wx user/);
 }
 assert.equal(fs.readFileSync(box.config,'utf8'),before,'nothing was written');
 assert.equal(box.restarts(),0);
});

test('the older spellings keep working, so a rename strands nobody',async()=>{
 const box=sandbox('qq',{owner:'OWNER',userIds:['GUEST']});
 assert.equal(await box.run('userdel GUEST'),true);
 assert.deepEqual(box.section().user_ids,[]);
 assert.equal(await box.run('list'),true);
 assert.match(box.messages.at(-1).message,/当前名单/);
});

test('reading the list needs no administrator rights; deleting does',async()=>{
 const box=sandbox('qq',{owner:'OWNER',userIds:['GUEST']});
 // Whoever sits at the terminal can read platforms.json anyway; requiring root to
 // print it would only teach people to look at the file by hand.
 assert.equal(await box.run('user',501),true);
 assert.match(box.messages[0].message,/当前名单：OWNER、GUEST/);
 assert.equal(box.restarts(),0,'reading is not a change');
 const before=fs.readFileSync(box.config,'utf8');
 await box.run('deluser GUEST',501);
 assert.match(box.messages[1].message,/管理员身份/);
 assert.equal(fs.readFileSync(box.config,'utf8'),before,'a refused delete writes nothing');
});

test('an account cannot be removed from a non-root session or from an unknown platform',async()=>{
 const box=sandbox('qq',{owner:'OWNER',userIds:['GUEST']});
 const before=fs.readFileSync(box.config,'utf8');
 await box.run('deluser GUEST',501);
 assert.equal(fs.readFileSync(box.config,'utf8'),before);
 assert.match(box.messages[0].message,/管理员身份/);
 assert.equal(box.restarts(),0);
 await assert.rejects(()=>whitelistCommand({platform:'mastodon',parts:['deluser','x'],config:box.config,notify(){},restart:async()=>{}}),/未知平台/);
});

test('only an empty command is left to the credential prompt',async()=>{
 const box=sandbox('telegram',{owner:'42'});
 const before=fs.readFileSync(box.config,'utf8');
 assert.equal(await box.run(''),false,'without arguments the caller asks for credentials');
 // A wrong word must not be answered with "please type a secret": that is how a
 // stray argument reads as a credential prompt and the person is left guessing.
 for(const args of ['some-token-value','add 7','deluser 7 8']) {
  assert.equal(await box.run(args),true,`${args} was handed to the credential prompt`);
  assert.match(box.messages.at(-1).message,/^用法：/,`${args} was answered with something other than the usage`);
  assert.match(box.messages.at(-1).message,/user_ids/);
  assert.equal(box.restarts(),0,'a typo writes nothing');
  assert.equal(fs.readFileSync(box.config,'utf8'),before);
 }
});
