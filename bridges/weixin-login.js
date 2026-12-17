'use strict';
const fs=require('node:fs');
const path=require('node:path');
// 扫码链接的有效期只在这里写一次：界面上要说的「几分钟内有效」和真正的 deadline
// 必须对得上，两处各写一个数字迟早会互相打脸。
const SCAN_WINDOW_MS=10*60*1000;
const SCAN_TIMEOUT='链接超时未连接';
function trustedBase(value) {
 const u=new URL(value);
 if(u.protocol!=='https:' || u.username || u.password || u.port || !(u.hostname==='weixin.qq.com' || u.hostname.endsWith('.weixin.qq.com'))) throw Error('微信服务地址不可信');
 return u.origin;
}
function cancelled() {const error=Error('扫码已取消');error.cancelled=true;return error;}
// 扫码是给人做的事，不该由终端陪着等：调用方可以传 signal 取消，也可以在 onLink
// 里拿到原始链接放到自己的界面上（扩展把它挂在输入框上方，命令立刻返回）。取消后
// 一律不落盘，已经写下的账号文件也不动。
async function login({file,api,print,input,onLink,replace=false,signal,expiresIn=SCAN_WINDOW_MS,sleep=ms=>new Promise(r=>setTimeout(r,ms)),now=()=>Date.now()}) {
 if(fs.existsSync(file) && !replace) throw Error('微信账号文件已存在；请先停止桥接并自行备份、移走账号文件');
 if(replace && fs.existsSync(file)) {const st=fs.lstatSync(file);if(!st.isFile() || st.uid!==process.getuid() || (st.mode&0o077)!==0) throw Error('微信账号文件不安全');}
 fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
 // 申请二维码也是一次网络请求：取消时它同样要被打断，否则点了取消还得干等。
 let qr; try {qr=await api.beginLogin(signal);} catch(error) {if(signal?.aborted) throw cancelled();throw error;}
 if(signal?.aborted) throw cancelled();
 if(!qr.qrcode || !qr.qrcode_img_content) throw Error('服务未返回登录二维码');
 const link=qr.qrcode_img_content;
 if(typeof link!=='string'||link.length>4096||/[\s\p{C}\\]/u.test(link)||!/^https:\/\//i.test(link)) throw Error('微信扫码链接无效，请重新申请');
 trustedBase(link);
 print(`请用微信打开并扫描：${qr.qrcode_img_content}`);
 if(onLink) onLink(qr.qrcode_img_content);
 let base='https://ilinkai.weixin.qq.com',code; const deadline=now()+expiresIn;
 const timeout=new AbortController();
 const timer=setTimeout(()=>timeout.abort(),expiresIn);
 const polling=signal ? AbortSignal.any([signal,timeout.signal]) : timeout.signal;
 try {
  while(!timeout.signal.aborted && now()<deadline) {
   if(signal?.aborted) throw cancelled();
   const result=await api.loginStatus(qr.qrcode,base,code,polling);code=undefined;
   // 长轮询可能在截止前发出、截止后才返回。
   if(signal?.aborted) throw cancelled();
   if(timeout.signal.aborted || now()>=deadline || result.status==='expired') break;
   if(result.status==='scaned_but_redirect'){base=trustedBase(`https://${result.redirect_host}`);continue;}
   if(result.status==='need_verifycode'||result.status==='confirmed_but_need_verifycode'){code=await input('请输入微信显示的验证码：',polling);if(!code) throw Error('验证码输入已取消');continue;}
   if(['verify_code_blocked','binded_redirect'].includes(result.status)) throw Error('二维码过期或无法绑定，请重新登录');
   if(result.status==='confirmed'){
    if(!result.bot_token || !result.ilink_user_id || !result.ilink_bot_id) throw Error('登录响应缺少账号或扫码用户');
    const account={token:result.bot_token,owner:result.ilink_user_id,baseUrl:trustedBase(result.baseurl||base)};
    if(replace) {
     const temp=path.join(path.dirname(file),`.weixin-${require('node:crypto').randomBytes(8).toString('hex')}.tmp`);
     fs.writeFileSync(temp,JSON.stringify(account),{mode:0o600,flag:'wx'});
     try {fs.renameSync(temp,file);} catch(e) {try {fs.unlinkSync(temp);} catch {} throw e;}
    } else {
     try {fs.writeFileSync(file,JSON.stringify(account),{mode:0o600,flag:'wx'});} catch(e) {if(e.code==='EEXIST') throw Error('微信账号文件已存在，未覆盖');throw e;}
    }
    print('微信绑定成功；请启动微信桥接。');return;
   }
   await sleep(Math.min(500,deadline-now()));
  }
 } catch(error) {
  // 取消时正在飞的那次轮询会以 AbortError 结束；对外只承认一种结果。
  if(signal?.aborted) throw cancelled();
  if(timeout.signal.aborted || now()>=deadline) throw Error(SCAN_TIMEOUT);
  throw error;
 } finally {clearTimeout(timer);}
 if(signal?.aborted) throw cancelled();
 throw Error(SCAN_TIMEOUT);
}
if(require.main===module){console.error('请在 Pi 本机终端使用 /wx 设置微信凭据。');process.exitCode=1;}
module.exports={login,SCAN_WINDOW_MS,SCAN_TIMEOUT};
