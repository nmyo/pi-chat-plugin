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
test('adding an account writes it, tells the operator what the list became, and restarts',async()=>{
 const box=sandbox('telegram',{owner:'42'});
 assert.equal(await box.run('adduser 7'),true,'adduser is handled here, not as a credential prompt');
 assert.deepEqual(box.section().user_ids,[7]);
 assert.equal(box.section().credentials_file!==undefined,true,'the rest of the section is untouched');
 assert.equal(box.messages.length,1);
 assert.match(box.messages[0].message,/已加入白名单：7/);
 assert.match(box.messages[0].message,/42、7|7、42/,'the operator sees the whole list, owner included');
 assert.equal(box.restarts(),1,'the bridge has to re-read the file');
 assert.equal(await box.run('adduser 7'),true,'a duplicate is still a whitelist command');
 assert.equal(box.restarts(),1,'but it does not restart anything');
 assert.match(box.messages[1].message,/已经在名单里/);
});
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
test('a malformed id is rejected with the place the real id can be found',async()=>{
 const box=sandbox('weixin',{owner:'wxid_owner'});
 const before=fs.readFileSync(box.config,'utf8');
 await box.run(`adduser ${'x'.repeat(129)}`);
 assert.equal(box.restarts(),0,'nothing to restart when nothing was written');
 assert.equal(fs.readFileSync(box.config,'utf8'),before);
 assert.match(box.messages[0].message,/忽略未授权账号 <id>/);
 assert.match(box.messages[0].message,/pi-weixin/);
 const tg=sandbox('telegram',{owner:'42'});
 assert.equal(await tg.run('adduser abc'),true);
 assert.match(tg.messages[0].message,/数字用户 ID/);
 assert.equal(tg.restarts(),0);
});
test('an account listed with the wrong shape is reported, not silently dropped',async()=>{
 const box=sandbox('qq',{owner:'OWNER',userIds:'GUEST'});
 const before=fs.readFileSync(box.config,'utf8');
 await box.run('adduser GUEST');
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
 assert.match(box.messages[0].message,/adduser/,'the list says how to change it');
 assert.equal(box.restarts(),0,'reading is not a change');
 assert.equal(await box.run('user GUEST'),true,'a stray argument is refused, not ignored');
 // Anchored: the list message ends with the same usage sentence, so a message that
 // merely ends with it would pass a looser check.
 assert.match(box.messages[1].message,/^用法：\/qq adduser/);
 assert.equal(box.restarts(),0);
});

test('adding or removing without an id explains the usage instead of silently listing',async()=>{
 const box=sandbox('weixin',{owner:'wxid_owner'});
 const before=fs.readFileSync(box.config,'utf8');
 for(const args of ['adduser','deluser','adduser wxid_a wxid_b']) {
  assert.equal(await box.run(args),true);
  assert.match(box.messages.at(-1).message,/用法：\/wx adduser/);
 }
 assert.equal(fs.readFileSync(box.config,'utf8'),before,'nothing was written');
 assert.equal(box.restarts(),0);
});

test('the older spellings keep working, so a rename strands nobody',async()=>{
 const box=sandbox('qq',{owner:'OWNER'});
 assert.equal(await box.run('useradd GUEST'),true);
 assert.deepEqual(box.section().user_ids,['GUEST']);
 assert.equal(await box.run('userdel GUEST'),true);
 assert.deepEqual(box.section().user_ids,[]);
 assert.equal(await box.run('list'),true);
 assert.match(box.messages.at(-1).message,/当前名单/);
});
test('reading the list needs no administrator rights; adding does',async()=>{
 const box=sandbox('qq',{owner:'OWNER',userIds:['GUEST']});
 // Whoever sits at the terminal can read platforms.json anyway; requiring root to
 // print it would only teach people to look at the file by hand.
 assert.equal(await box.run('user',501),true);
 assert.match(box.messages[0].message,/当前名单：OWNER、GUEST/);
 assert.equal(box.restarts(),0,'reading is not a change');
 const before=fs.readFileSync(box.config,'utf8');
 await box.run('adduser NEW',501);
 assert.match(box.messages[1].message,/管理员身份/);
 assert.equal(fs.readFileSync(box.config,'utf8'),before,'a refused add writes nothing');
});

test('an account cannot be let in from a non-root session or from an unknown platform',async()=>{
 const box=sandbox('qq',{owner:'OWNER'});
 const before=fs.readFileSync(box.config,'utf8');
 await box.run('adduser GUEST',501);
 assert.equal(fs.readFileSync(box.config,'utf8'),before);
 assert.match(box.messages[0].message,/管理员身份/);
 assert.equal(box.restarts(),0);
 await assert.rejects(()=>whitelistCommand({platform:'mastodon',parts:['adduser','x'],config:box.config,notify(){},restart:async()=>{}}),/未知平台/);
});
test('only an empty command is left to the credential prompt',async()=>{
 const box=sandbox('telegram',{owner:'42'});
 const before=fs.readFileSync(box.config,'utf8');
 assert.equal(await box.run(''),false,'without arguments the caller asks for credentials');
 // A wrong word must not be answered with "please type a secret": that is how a
 // stray argument reads as a credential prompt and the person is left guessing.
 for(const args of ['some-token-value','add 7','adduser 7 8']) {
  assert.equal(await box.run(args),true,`${args} was handed to the credential prompt`);
  assert.match(box.messages.at(-1).message,/adduser/,`${args} was answered with something other than the usage`);
  assert.match(box.messages.at(-1).message,/deluser/);
  assert.equal(box.restarts(),0,'a typo writes nothing');
  assert.equal(fs.readFileSync(box.config,'utf8'),before);
 }
});
