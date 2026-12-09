'use strict';
const fs=require('node:fs');
const path=require('node:path');
function trustedBase(value) {
 const u=new URL(value);
 if(u.protocol!=='https:' || u.username || u.password || u.port || !(u.hostname==='weixin.qq.com' || u.hostname.endsWith('.weixin.qq.com'))) throw Error('微信服务地址不可信');
 return u.origin;
}
async function login({file,api,print,input,sleep=ms=>new Promise(r=>setTimeout(r,ms)),now=()=>Date.now()}) {
 if(fs.existsSync(file)) throw Error('微信账号文件已存在；请先停止桥接并自行备份、移走账号文件');
 fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
 const qr=await api.beginLogin(); if(!qr.qrcode || !qr.qrcode_img_content) throw Error('服务未返回登录二维码');
 print(`请用微信打开并扫描：${qr.qrcode_img_content}`);
 let base='https://ilinkai.weixin.qq.com',code; const deadline=now()+180000;
 while(now()<deadline) {
  const result=await api.loginStatus(qr.qrcode,base,code);code=undefined;
  if(result.status==='scaned_but_redirect'){base=trustedBase(`https://${result.redirect_host}`);continue;}
  if(result.status==='need_verifycode'||result.status==='confirmed_but_need_verifycode'){code=await input('请输入微信显示的验证码：');if(!code) throw Error('验证码输入已取消');continue;}
  if(['expired','verify_code_blocked','binded_redirect'].includes(result.status)) throw Error('二维码过期或无法绑定，请重新登录');
  if(result.status==='confirmed'){
   if(!result.bot_token || !result.ilink_user_id || !result.ilink_bot_id) throw Error('登录响应缺少账号或扫码用户');
   const account={token:result.bot_token,owner:result.ilink_user_id,baseUrl:trustedBase(result.baseurl||base)};
   try {fs.writeFileSync(file,JSON.stringify(account),{mode:0o600,flag:'wx'});} catch(e) {if(e.code==='EEXIST') throw Error('微信账号文件已存在，未覆盖');throw e;}
   print('微信绑定成功；请启动微信桥接。');return;
  }
  await sleep(500);
 }
 throw Error('扫码等待超时');
}
async function main(){
 const {readSettings}=require('../lib/config');const file=readSettings().weixin?.account_file;
 if(!file) throw Error('微信配置缺少 account_file，请先配置 platforms.json');
 const api=await import('./weixin-api.mjs');
 const rl=require('node:readline/promises').createInterface({input:process.stdin,output:process.stdout});
 try {await login({file,api,print:console.log,input:q=>rl.question(q)});} finally {rl.close();}
}
if(require.main===module)main().catch(e=>{console.error(e.message?.includes('账号文件已存在') ? '微信账号文件已存在；请先停止桥接并自行备份、移走账号文件。' : '微信登录失败：请检查账号文件、扫码状态及网络后重试');process.exitCode=1;});
module.exports={login};
