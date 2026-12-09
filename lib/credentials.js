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
function saveCredentials({agentDir,config,platform,values}) {
 if(platform!=='qq' && platform!=='telegram') throw Error('未知平台');
 if(platform==='qq' && ![values.appid,values.secret,values.owner].every(v=>typeof v==='string' && v.trim())) throw Error('QQ 凭据不完整');
 if(platform==='telegram' && (!(typeof values.token==='string' && values.token.trim()) || !/^\d+$/.test(values.userId))) throw Error('Telegram 凭据或用户 ID 无效');
 const settings=JSON.parse(fs.readFileSync(config,'utf8'));
 if(!settings[platform] || typeof settings[platform]!=='object') throw Error('请先配置平台与独立会话目录');
 const dir=credentialDirectory(agentDir), entries=platform==='qq' ? [['appid_file','qq-appid',values.appid],['secret_file','qq-secret',values.secret],['user_openid_file','qq-owner',values.owner]] : [['token_file','telegram-token',values.token]];
 // New immutable files avoid partial updates and never overwrite existing credentials.
 const suffix=require('node:crypto').randomBytes(8).toString('hex');
 for(const [key,name,value] of entries) {
  const file=path.join(dir,`${name}-${suffix}`);
  fs.writeFileSync(file,value,{mode:0o600,flag:'wx'}); settings[platform][key]=file;
 }
 if(platform==='telegram') settings.telegram.user_id=Number(values.userId);
 const tmp=path.join(path.dirname(config),`.platforms-${suffix}.tmp`);
 fs.writeFileSync(tmp,JSON.stringify(settings,null,2)+'\n',{mode:0o600,flag:'wx'});
 fs.renameSync(tmp,config);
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
module.exports={credentialDirectory,saveCredentials,preflightWeixin,registerWeixin,terminalAllowed};
