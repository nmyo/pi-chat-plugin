'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {login}=require('../bridges/weixin-login');
test('扫码绑定保存私有账号且拒绝覆盖',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wx-login-test-')), file=path.join(dir,'account.json');
 const output=[]; let calls=0;
 const api={beginLogin:async()=>({qrcode:'qr',qrcode_img_content:'https://example.test/qr'}),loginStatus:async()=>{calls++;return {status:'confirmed',bot_token:'secret',ilink_user_id:'owner',ilink_bot_id:'bot',baseurl:'https://ilinkai.weixin.qq.com'};}};
 await login({file,api,print:s=>output.push(s),input:async()=>'',sleep:async()=>{}});
 assert.equal(JSON.parse(fs.readFileSync(file)).owner,'owner'); assert.equal(fs.statSync(file).mode&0o777,0o600); assert.ok(output.some(x=>x.includes('https://example.test/qr'))); assert.ok(!output.join('').includes('secret'));
 await assert.rejects(login({file,api,print:()=>{},input:async()=>{}}),/已存在/); assert.equal(calls,1);
});
test('重新绑定只在扫码成功后原子替换原账号',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wx-login-replace-')),file=path.join(dir,'account.json');
 fs.writeFileSync(file,JSON.stringify({token:'old',owner:'old'}),{mode:0o600});
 const api={beginLogin:async()=>({qrcode:'qr',qrcode_img_content:'qr'}),loginStatus:async()=>({status:'confirmed',bot_token:'new',ilink_user_id:'new-owner',ilink_bot_id:'bot',baseurl:'https://ilinkai.weixin.qq.com'})};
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
 const api={beginLogin:async()=>({qrcode:'qr',qrcode_img_content:'qr'}),loginStatus:async()=>({status:'scaned_but_redirect',redirect_host:'evil.test'})};
 await assert.rejects(login({file,api,print:()=>{},sleep:async()=>{}}),/不可信/); assert.equal(fs.existsSync(file),false);
});
