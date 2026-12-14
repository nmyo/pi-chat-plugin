'use strict';
const fs=require('node:fs');
const path=require('node:path');
function credentialDirectory(agentDir) {
 const root=fs.realpathSync(agentDir);
 let dir=root;
 for(const part of ['chat-bridge','credentials']) {
  dir=path.join(dir,part);
  try {fs.mkdirSync(dir,{mode:0o700});} catch(e) {if(e.code!=='EEXIST')throw e;}
  const stat=fs.lstatSync(dir);
  if(!stat.isDirectory() || stat.isSymbolicLink() || stat.uid!==process.getuid() || (stat.mode&0o077)!==0) throw Error('凭据目录必须由当前用户持有、权限为 700 且不能是符号链接');
 }
 return dir;
}
function validateCredentialPath(agentDir,file) {
 const root=fs.realpathSync(agentDir), dir=path.join(root,'chat-bridge','credentials');
 for(const part of [path.dirname(dir),dir]) {const st=fs.lstatSync(part);if(!st.isDirectory() || st.isSymbolicLink() || st.uid!==process.getuid() || (st.mode&0o077)) throw Error('凭据目录不安全，请在 Pi 本机终端重新设置');}
 if(typeof file!=='string' || path.dirname(path.resolve(file))!==dir) throw Error('凭据不在统一目录，请在 Pi 本机终端重新设置');
 const st=fs.lstatSync(file);
 if(!st.isFile() || st.isSymbolicLink() || st.uid!==process.getuid() || (st.mode&0o077)) throw Error('凭据文件不安全，请在 Pi 本机终端重新设置');
 return file;
}
function saveCredentials({agentDir,config,platform,values}) {
 if(platform!=='qq' && platform!=='telegram') throw Error('未知平台');
 if(platform==='qq' && ![values.appid,values.secret,values.owner].every(v=>typeof v==='string' && v.trim())) throw Error('QQ 凭据不完整');
 if(platform==='telegram' && (!(typeof values.token==='string' && values.token.trim()) || !/^\d+$/.test(values.userId) || !Number.isSafeInteger(Number(values.userId)) || Number(values.userId)<=0)) throw Error('Telegram 凭据或用户 ID 无效');
 const settings=JSON.parse(fs.readFileSync(config,'utf8'));
 if(!settings[platform] || typeof settings[platform]!=='object') throw Error('请先配置平台与独立会话目录');
 const dir=credentialDirectory(agentDir);
 {
  const configured=settings[platform].credentials_file;
  const file=configured || path.join(dir,`${platform}-credentials.json`);
  if(path.dirname(path.resolve(file))!==dir) throw Error('凭据不在统一目录');
  if(fs.existsSync(file)) {const st=fs.lstatSync(file);if(!st.isFile() || st.uid!==process.getuid() || (st.mode&0o077)!==0) throw Error('凭据文件不安全'); if(!configured) throw Error('目标凭据文件已存在，请先检查配置');}
  const suffix=require('node:crypto').randomBytes(8).toString('hex');
  const tmp=path.join(dir,`.${platform}-${suffix}.tmp`);
  const payload=platform==='qq' ? {appid:values.appid,secret:values.secret,owner:values.owner} : {token:values.token,userId:Number(values.userId)};
  fs.writeFileSync(tmp,JSON.stringify(payload),{mode:0o600,flag:'wx'});
  try {fs.renameSync(tmp,file);} catch(e) {try {fs.unlinkSync(tmp);} catch {} throw e;}
  if(configured) return;
  const legacyKeys=platform==='qq' ? ['appid_file','secret_file','user_openid_file'] : ['token_file'];
  const old=legacyKeys.map(key=>settings[platform][key]).filter(x=>typeof x==='string');
  for(const key of legacyKeys) delete settings[platform][key];
  if(platform==='telegram') delete settings.telegram.user_id;
  settings[platform].credentials_file=file;
  const cfgTmp=path.join(path.dirname(config),`.platforms-${suffix}.tmp`);
  try {
   fs.writeFileSync(cfgTmp,JSON.stringify(settings,null,2)+'\n',{mode:0o600,flag:'wx'});
   fs.renameSync(cfgTmp,config);
  } catch(e) {
   try {fs.unlinkSync(cfgTmp);} catch {}
   try {fs.unlinkSync(file);} catch {}
   throw e;
  }
  // Only remove regular files inside the managed directory, after the atomic
  // config switch and only if no other platform still references them.
  const references=Object.values(settings).flatMap(record=>record && typeof record==='object' ? Object.values(record).filter(v=>typeof v==='string').map(v=>path.resolve(v)) : []);
  for(const candidate of old) {
   const target=path.resolve(candidate);
   if(path.dirname(target)!==dir || target===file || references.includes(target)) continue;
   try {const st=fs.lstatSync(target);if(st.isFile() && st.uid===process.getuid()) fs.unlinkSync(target);} catch(e) {if(e.code!=='ENOENT') throw e;}
  }
  return;
 }
}
// Who may talk to the Telegram bot is the same config file that holds the platform
// settings: one home for the whitelist, so the terminal command and the bridge can
// never disagree about it.
function telegramUsers(config) {
 const settings=JSON.parse(fs.readFileSync(config,'utf8'));
 const telegram=settings.telegram;
 if(!telegram || typeof telegram!=='object') throw Error('请先在 platforms.json 里配置 telegram 段');
 const extra=telegram.user_ids===undefined?[]:telegram.user_ids;
 if(!Array.isArray(extra) || extra.some(id=>!Number.isSafeInteger(id) || id<=0)) throw Error('telegram.user_ids 必须是正整数列表');
 let owner;
 if(telegram.credentials_file) owner=JSON.parse(fs.readFileSync(telegram.credentials_file,'utf8')).userId;
 else owner=telegram.user_id;
 if(!Number.isSafeInteger(owner) || owner<=0) throw Error('还没有设置主人账号，先在本机终端用 /tg 设置凭据');
 return {owner,extra,ids:[owner,...extra.filter(id=>id!==owner)].sort((a,b)=>a-b)};
}
function addTelegramUser({config,account}) {
 if(!Number.isSafeInteger(account) || account<=0) throw Error('账号必须是数字用户 ID');
 const settings=JSON.parse(fs.readFileSync(config,'utf8'));
 const {owner,extra,ids}=telegramUsers(config);
 if(owner===account || extra.includes(account)) return {added:false,ids};
 settings.telegram.user_ids=[...extra,account].sort((a,b)=>a-b);
 const suffix=require('node:crypto').randomBytes(8).toString('hex');
 const tmp=path.join(path.dirname(config),`.platforms-${suffix}.tmp`);
 // Same file, same mode: it decides who may drive this machine through the bot, so a
 // rewrite must not let the umask widen it.
 const mode=fs.statSync(config).mode&0o777;
 try {
  fs.writeFileSync(tmp,JSON.stringify(settings,null,2)+'\n',{mode,flag:'wx'});
  fs.chmodSync(tmp,mode);
  fs.renameSync(tmp,config);
 } catch(e) {
  try {fs.unlinkSync(tmp);} catch {}
  throw e;
 }
 return {added:true,ids:[...ids,account].sort((a,b)=>a-b)};
}
function preflightWeixin({agentDir,config}) {
 const settings=JSON.parse(fs.readFileSync(config,'utf8'));
 if(!settings.weixin?.session_dir || !settings.weixin?.state_dir) throw Error('请先配置微信会话和状态目录');
 fs.accessSync(config,fs.constants.R_OK | fs.constants.W_OK);
 fs.accessSync(path.dirname(config),fs.constants.W_OK);
 return credentialDirectory(agentDir);
}
function registerWeixin({agentDir,config,file}) {
 const dir=credentialDirectory(agentDir), resolved=fs.realpathSync(file);
 if(path.dirname(resolved)!==dir || !fs.lstatSync(file).isFile()) throw Error('微信账号文件不在安全凭据目录');
 const settings=JSON.parse(fs.readFileSync(config,'utf8'));
 if(!settings.weixin?.session_dir || !settings.weixin?.state_dir) throw Error('请先配置微信会话和状态目录');
 const suffix=require('node:crypto').randomBytes(8).toString('hex');
 settings.weixin.account_file=resolved;
 const tmp=path.join(path.dirname(config),`.platforms-${suffix}.tmp`);
 fs.writeFileSync(tmp,JSON.stringify(settings,null,2)+'\n',{mode:0o600,flag:'wx'});fs.renameSync(tmp,config);
}
function terminalAllowed({mode,stdinTTY,stdoutTTY,bridge}) {return mode==='tui' && stdinTTY===true && stdoutTTY===true && !bridge;}
module.exports={credentialDirectory,validateCredentialPath,saveCredentials,preflightWeixin,registerWeixin,terminalAllowed,telegramUsers,addTelegramUser};
