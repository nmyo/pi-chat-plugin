'use strict';
// The terminal side of the whitelist: `/tg`, `/qq` and `/wx` share one parser so the
// three platforms cannot drift apart in what they accept or what they say.
// Kept out of the extension so it can be tested without a TUI or systemd.
const {platformUsers,addPlatformUser,removePlatformUser}=require('./credentials');
const NAMES={telegram:'tg',qq:'qq',weixin:'wx'};
const WHAT={telegram:'数字ID',qq:'openid',weixin:'账号ID'};
// Where the id in the log line comes from, per platform: the bridges all print the
// same wording, so the hint can too.
function hint(platform) {
 if(platform==='telegram') return '账号必须是数字用户 ID：让对方给机器人发一条消息，日志里会出现「忽略未授权账号 <数字>」，那个数字就是。';
 return `账号必须是对方在平台上的 ${WHAT[platform]}：让对方给机器人发一条消息（不会得到回复），journalctl -u pi-${platform} 里会出现「忽略未授权账号 <id>」，那个就是。`;
}
// What the terminal accepts after the command word. One line for all three platforms
// and for every way of getting the arguments wrong: the point is that the person
// typed something the command does not do, and that an id belongs in an argument
// while a credential never does.
function usage(platform) {
 const name=NAMES[platform]||platform, what=WHAT[platform]||'账号';
 return `用法：/${name} useradd <${what}> 加账号，/${name} userdel <${what}> 删账号，不带参数看当前名单；/${name} start、/${name} stop 控制服务。凭据是交互输入的，不写在命令后面。`;
}
// Returns true when the arguments were a whitelist command, so the caller stops
// instead of treating them as a credential prompt.
async function whitelistCommand({platform,parts,config,notify,restart,uid=process.getuid?.()}) {
 const sub=parts[0];
 // No arguments at all is the credential prompt, which is the caller's business.
 // Anything else is answered here: a typo must not read as "please type a secret".
 if(!sub) return false;
 if(!NAMES[platform]) throw Error('未知平台');
 const name=NAMES[platform],what=WHAT[platform];
 if(sub!=='useradd' && sub!=='userdel') {notify(usage(platform),'error');return true;}
 // Arity before permissions: a mistyped line is not a reason to run Pi as root.
 if(parts.length>2) {notify(usage(platform),'error');return true;}
 if(uid!==0) {notify('请以管理员身份运行 Pi 后配置系统服务。','error');return true;}
 if(!parts[1]) {
  try {
   const {owner,ids}=platformUsers(config,platform);
   notify(`当前名单：${ids.join('、')}（${owner} 是凭据里配置的账号，总能用，不用写进名单）。用法：/${name} useradd <${what}> 添加，/${name} userdel <${what}> 移除。`,'info');
  } catch(e) {notify(`读不了名单：${e instanceof Error?e.message:'未知错误'}`,'error');}
  return true;
 }
 if(platform==='telegram' && !/^\d+$/.test(parts[1])) {notify(hint(platform),'error');return true;}
 const account=platform==='telegram' ? Number(parts[1]) : parts[1];
 try {
  if(sub==='useradd') {
   const {added,ids}=addPlatformUser({config,platform,account});
   if(!added) {notify(`${parts[1]} 已经在名单里了，不用重复添加。`,'info');return true;}
   notify(`已加入白名单：${parts[1]}，现在允许 ${ids.join('、')}。正在重启 ${platform} 服务让它生效。`,'info');
  } else {
   let removed,ids;
   try {
    ({removed,ids}=removePlatformUser({config,platform,account}));
   } catch(e) {
    // Refusing the account named in the credentials is a decision, not a failed
    // write: reporting it as "名单没写成" would send the operator to look for a
    // permissions problem that is not there.
    const reason=e instanceof Error?e.message:'未知错误';
    notify(/凭据里配置的账号/.test(reason) ? reason : `名单没写成：${reason}`,'error');
    return true;
   }
   // Not being in the list is the answer to the question, not an error.
   if(!removed) {notify(`${parts[1]} 不在名单里，本来就不用删。`,'info');return true;}
   notify(`已从白名单移除：${parts[1]}，剩下 ${ids.join('、')}。正在重启 ${platform} 服务让它生效。`,'info');
  }
 } catch(e) {
  // Writing failed or the config is malformed: say so and do not pretend the account
  // is in (or out). The file is untouched, so a restart would change nothing.
  notify(`名单没写成：${e instanceof Error?e.message:'未知错误'}`,'error');
  return true;
 }
 await restart();
 return true;
}
module.exports={whitelistCommand,usage};
