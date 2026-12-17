'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
test('微信接口按实际流量拒绝超限响应', async t=>{
 const {beginLogin}=await import('../bridges/weixin-api.mjs');
 t.mock.method(globalThis,'fetch',async()=>new Response(new Uint8Array(4*1024*1024+1)));
 await assert.rejects(beginLogin(),/响应过大/);
});
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {login}=require('../bridges/weixin-login');
test('login refuses untrusted or multiline links before display',async()=>{
 for(const link of ['https://example.test/','https://weixin.qq.com/\nother']){
  const displayed=[];
  await assert.rejects(login({file:path.join(os.tmpdir(),'unused-qr-test.json'),api:{beginLogin:async()=>({qrcode:'q',qrcode_img_content:link})},print:x=>displayed.push(x)}));
  assert.deepEqual(displayed,[]);
 }
});
test('扫码绑定保存私有账号且拒绝覆盖',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wx-login-test-')), file=path.join(dir,'account.json');
 const output=[]; let calls=0;
 const api={beginLogin:async()=>({qrcode:'qr',qrcode_img_content:'https://weixin.qq.com/qr'}),loginStatus:async()=>{calls++;return {status:'confirmed',bot_token:'secret',ilink_user_id:'owner',ilink_bot_id:'bot',baseurl:'https://ilinkai.weixin.qq.com'};}};
 await login({file,api,print:s=>output.push(s),input:async()=>'',sleep:async()=>{}});
 assert.equal(JSON.parse(fs.readFileSync(file)).owner,'owner'); assert.equal(fs.statSync(file).mode&0o777,0o600); assert.ok(output.some(x=>x.includes('https://weixin.qq.com/qr'))); assert.ok(!output.join('').includes('secret'));
 await assert.rejects(login({file,api,print:()=>{},input:async()=>{}}),/已存在/); assert.equal(calls,1);
});
test('重新绑定只在扫码成功后原子替换原账号',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wx-login-replace-')),file=path.join(dir,'account.json');
 fs.writeFileSync(file,JSON.stringify({token:'old',owner:'old'}),{mode:0o600});
 const api={beginLogin:async()=>({qrcode:'qr',qrcode_img_content:'https://weixin.qq.com/qr'}),loginStatus:async()=>({status:'confirmed',bot_token:'new',ilink_user_id:'new-owner',ilink_bot_id:'bot',baseurl:'https://ilinkai.weixin.qq.com'})};
 await login({file,api,print:()=>{},input:async()=>'',replace:true});
 assert.equal(JSON.parse(fs.readFileSync(file)).owner,'new-owner');
 assert.deepEqual(fs.readdirSync(dir),['account.json']);
});
test('重新绑定失败保留原账号',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wx-login-fail-')),file=path.join(dir,'account.json');
 fs.writeFileSync(file,'old',{mode:0o600});
 await assert.rejects(login({file,api:{beginLogin:async()=>{throw Error('offline');}},print:()=>{},replace:true}));
 assert.equal(fs.readFileSync(file,'utf8'),'old');
});
test('拒绝不可信重定向且不保存账号',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wx-login-test-')),file=path.join(dir,'account.json');
 const api={beginLogin:async()=>({qrcode:'qr',qrcode_img_content:'https://weixin.qq.com/qr'}),loginStatus:async()=>({status:'scaned_but_redirect',redirect_host:'evil.test'})};
 await assert.rejects(login({file,api,print:()=>{},sleep:async()=>{}}),/不可信/); assert.equal(fs.existsSync(file),false);
});
// 扫码链接出来以后人可能正在干别的，取消必须立刻生效、不写文件，而且取消时正飞着
// 的那次轮询要真的被打断（不然界面停了、请求还在跑）。
test('取消扫码立刻结束且不保存账号',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wx-login-cancel-')),file=path.join(dir,'account.json');
 const controller=new AbortController(); let calls=0,seenSignal;
 const api={beginLogin:async()=>({qrcode:'qr',qrcode_img_content:'https://weixin.qq.com/qr'}),loginStatus:async(_qr,_base,_code,signal)=>{calls++;seenSignal=signal;controller.abort();return {status:'waiting'};}};
 await assert.rejects(login({file,api,signal:controller.signal,print:()=>{},sleep:async()=>{}}),/扫码已取消/);
 assert.equal(calls,1,'取消后不再轮询'); assert.equal(seenSignal.aborted,true,'轮询拿得到取消信号'); assert.equal(fs.existsSync(file),false,'取消不落盘');
});
test('取消时正在飞的轮询以 AbortError 结束，对外仍只说取消',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wx-login-abort-')),file=path.join(dir,'account.json');
 const controller=new AbortController();
 const api={beginLogin:async()=>({qrcode:'qr',qrcode_img_content:'https://weixin.qq.com/qr'}),loginStatus:async()=>{controller.abort();throw Object.assign(Error('aborted'),{name:'AbortError'});}};
 await assert.rejects(login({file,api,signal:controller.signal,print:()=>{},sleep:async()=>{}}),/扫码已取消/);
 assert.equal(fs.existsSync(file),false);
});
test('确认和取消同时到时不保存账号',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wx-login-race-')),file=path.join(dir,'account.json');
 const controller=new AbortController();
 const api={beginLogin:async()=>({qrcode:'qr',qrcode_img_content:'https://weixin.qq.com/qr'}),loginStatus:async()=>{controller.abort();return {status:'confirmed',bot_token:'secret',ilink_user_id:'owner',ilink_bot_id:'bot',baseurl:'https://ilinkai.weixin.qq.com'};}};
 await assert.rejects(login({file,api,signal:controller.signal,print:()=>{},sleep:async()=>{}}),/扫码已取消/);
 assert.equal(fs.existsSync(file),false,'取消优先于确认');
});
test('轮询返回确认时已超时，不保存账号',async()=>{
 const file=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'wx-late-')),'account.json');
 let time=0;
 const api={beginLogin:async()=>({qrcode:'qr',qrcode_img_content:'https://weixin.qq.com/qr'}),loginStatus:async()=>{
  time=600000;
  return {status:'confirmed',bot_token:'test',ilink_user_id:'owner',ilink_bot_id:'bot'};
 }};
 await assert.rejects(login({file,api,print:()=>{},now:()=>time}),/链接超时未连接/);
 assert.equal(fs.existsSync(file),false);
});
test('等待十分钟后中断未返回的轮询',async()=>{
 assert.equal(require('../bridges/weixin-login').SCAN_WINDOW_MS,600000);
 const file=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'wx-late-')),'account.json');
 const api={beginLogin:async()=>({qrcode:'qr',qrcode_img_content:'https://weixin.qq.com/qr'}),loginStatus:(_qr,_base,_code,signal)=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)))};
 await assert.rejects(login({file,api,print:()=>{},expiresIn:25,now:()=>0}),/链接超时未连接/);
 assert.equal(fs.existsSync(file),false);
});
test('取消也打断申请二维码',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wx-login-begin-')),file=path.join(dir,'account.json');
 const controller=new AbortController();
 const api={beginLogin:async(signal)=>{assert.equal(signal,controller.signal,'申请二维码拿得到取消信号');controller.abort();throw Object.assign(Error('aborted'),{name:'AbortError'});}};
 await assert.rejects(login({file,api,signal:controller.signal,print:()=>{},sleep:async()=>{}}),/扫码已取消/);
 assert.equal(fs.existsSync(file),false);
});
