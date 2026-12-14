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
// Who may talk to a bot is the same config file that holds the platform settings: one
// home for the whitelist, so the terminal command and the bridge can never disagree
// about it. The owner is implicit, so an install that never listed anyone keeps
// working unchanged.
const PLATFORM_NAMES={telegram:'Telegram',qq:'QQ',weixin:'微信'};
function platformSection(settings,platform) {
 if(!PLATFORM_NAMES[platform]) throw Error('未知平台');
 const section=settings[platform];
 if(!section || typeof section!=='object') throw Error(`请先在 platforms.json 里配置 ${platform} 段`);
 return section;
}
// The paths here come out of platforms.json, which is the file that already decides
// what the bridges read and who they answer: it is not input typed into a chat, and
// it is trusted the way the bridge trusts it. A whitelist that found the owner
// somewhere else would name a different person than the bridge answers.
function readOwner(platform,section) {
 if(platform==='telegram') {
  return section.credentials_file ? JSON.parse(fs.readFileSync(section.credentials_file,'utf8')).userId : section.user_id;
 }
 if(platform==='qq') {
  // The bridge reads either the credentials file or the older plain openid file;
  // the whitelist has to come from the same place or it names the wrong owner.
  if(section.credentials_file) return JSON.parse(fs.readFileSync(section.credentials_file,'utf8')).owner;
  return section.user_openid_file ? fs.readFileSync(section.user_openid_file,'utf8').trim() : undefined;
 }
 return section.account_file ? JSON.parse(fs.readFileSync(section.account_file,'utf8')).owner : undefined;
}
// Telegram user ids are numbers; QQ openids and WeChat ids are tokens. Both rules are
// the ones the bridges enforce at start, so what can be written here is what they
// will accept.
// Every message about the list names the field and the section that explains it, so
// the terminal, the bridge startup and doctor all say the same thing.
const USER_IDS_HINT='字段说明见 docs/deployment.md 第 3 节。';
function validAccount(platform,value) {
 if(platform==='telegram') return Number.isSafeInteger(value) && value>0;
 return typeof value==='string' && value.length>0 && value.length<=128 && value.trim()===value && !/\s/.test(value);
}
function accountExample(platform) {
 if(platform==='telegram') return '账号必须是数字用户 ID：让对方给机器人发一条消息，日志里会出现「忽略未授权账号 <数字>」，那个数字就是。'+USER_IDS_HINT;
 return '账号 ID 不能带空格：让对方给机器人发一条消息（不会得到回复），journalctl -u pi-'+platform+' 里会出现「忽略未授权账号 <id>」，那个 ID 就是。'+USER_IDS_HINT;
}
function platformUsers(config,platform) {
 const settings=JSON.parse(fs.readFileSync(config,'utf8'));
 const section=platformSection(settings,platform);
 const extra=section.user_ids===undefined?[]:section.user_ids;
 if(!Array.isArray(extra) || extra.some(id=>!validAccount(platform,id))) {
  throw Error(platform==='telegram'
   ? 'telegram.user_ids 必须是正整数列表，例如 [123456789]。'+USER_IDS_HINT
   : `${platform}.user_ids 必须是字符串列表，项不能带空格。`+USER_IDS_HINT);
 }
 const owner=readOwner(platform,section);
 if(!validAccount(platform,owner)) {
  throw Error(platform==='telegram'
   ? '还没有读到账号，先在本机终端用 /tg 设置凭据。'+USER_IDS_HINT
   : `还没有读到账号，先在本机终端用 ${platform==='qq'?'/qq':'/wx'} 设置凭据。`+USER_IDS_HINT);
 }
 const rest=extra.filter(id=>id!==owner);
 const sorted=rest.sort((a,b)=>platform==='telegram' ? a-b : (a<b?-1:a>b?1:0));
 // Numbers read better fully sorted; openids and from_user_ids have no natural order,
 // so the owner stays first there and the rest is alphabetical.
 return {owner,extra,sorted,ids:platform==='telegram' ? [owner,...sorted].sort((a,b)=>a-b) : [owner,...sorted]};
}
function writeSettings(config,settings) {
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
}
function addPlatformUser({config,platform,account}) {
 if(!validAccount(platform,account)) throw Error(accountExample(platform));
 const settings=JSON.parse(fs.readFileSync(config,'utf8'));
 const {owner,extra,ids}=platformUsers(config,platform);
 if(owner===account || extra.includes(account)) return {added:false,ids};
 platformSection(settings,platform).user_ids=platform==='telegram'
  ? [...extra,account].sort((a,b)=>a-b)
  : [...extra,account].sort();
 writeSettings(config,settings);
 const next=platform==='telegram'
  ? [...extra,account,owner].sort((a,b)=>a-b)
  : [owner,...extra.concat([account]).sort()];
 return {added:true,ids:next};
}
// Removing is the same boundary as adding: it decides who may drive this machine.
// The owner is not in the list to begin with, so it cannot be removed here -- that
// would mean handing the bot to somebody else, which is a credentials change.
function removePlatformUser({config,platform,account}) {
 if(!validAccount(platform,account)) throw Error(accountExample(platform));
 const settings=JSON.parse(fs.readFileSync(config,'utf8'));
 const {owner,extra,sorted,ids}=platformUsers(config,platform);
 if(account===owner) throw Error('这是凭据里配置的账号，不在名单里，删不掉；要换它请重新设置凭据');
 if(!extra.includes(account)) return {removed:false,ids};
 platformSection(settings,platform).user_ids=extra.filter(id=>id!==account);
 writeSettings(config,settings);
 return {removed:true,ids:[owner,...sorted.filter(id=>id!==account)]};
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
module.exports={credentialDirectory,validateCredentialPath,saveCredentials,preflightWeixin,registerWeixin,terminalAllowed,platformUsers,addPlatformUser,removePlatformUser};
