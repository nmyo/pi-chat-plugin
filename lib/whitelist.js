'use strict';
// The terminal side of the whitelist: `/tg`, `/qq` and `/wx` share one parser so the
// three platforms cannot drift apart in what they accept or what they say.
// Kept out of the extension so it can be tested without a TUI or systemd.
const {platformUsers,removePlatformUser}=require('./credentials');
const NAMES={telegram:'tg',qq:'qq',weixin:'wx'};
const WHAT={telegram:'数字ID',qq:'openid',weixin:'账号ID'};
// Where the id in the log line comes from, per platform: the bridges all print the
// same wording, so the hint can too. Only the delete path gets far enough to need it
// -- an unknown account is either in the list or not, and the operator is asking so
// that they can find the id.
function hint(platform) {
 if(platform==='telegram') return '账号必须是数字用户 ID：让对方给机器人发一条消息，日志里会出现「忽略未授权账号 <数字>」，那个数字就是。';
 return `账号必须是对方在平台上的 ${WHAT[platform]}：让对方给机器人发一条消息（不会得到回复），journalctl -u pi-${platform} 里会出现「忽略未授权账号 <id>」，那个就是。`;
}
// What follows the command word. `deluser` reads in the order it acts; `user` on its
// own is the list, because that is the word people reach for when they want to know
// who is allowed. The older `userdel`/`list` are accepted as the same thing: renaming
// a command should not strand the person who has used it before.
//
// There is no `adduser`. Adding somebody is not a maintenance of an existing install
// but a decision about the machine: it is the same act as the first setup, and the
// first setup has never taken arguments -- `/wx` scans, `/qq` asks for its three
// values, `/tg` asks for the token and the account. So the account is written the way
// it is documented, in `user_ids`, and the bridge picks it up on the next start.
const SUBS={deluser:'del',userdel:'del',user:'list',list:'list'};
// What the terminal accepts after the command word. One line for all three platforms
// and for every way of getting the arguments wrong: the point is that the person
// typed something the command does not do, that a credential never belongs in an
// argument, and that adding an account is a file edit rather than a subcommand.
function usage(platform) {
 const name=NAMES[platform]||platform, what=WHAT[platform]||'账号';
 return `用法：/${name} user 看当前名单，/${name} deluser <${what}> 删账号，/${name} start、/${name} stop 控制服务。`
  +`加账号不用子命令：把 ${what} 写进 platforms.json 里 ${platform} 段的 user_ids，再重启服务（见 docs/deployment.md 第 3 节）。`
  +`凭据是交互输入的，不写在命令后面。`;
}
// Returns true when the arguments were a whitelist command, so the caller stops
// instead of treating them as a credential prompt.
async function whitelistCommand({platform,parts,config,notify,restart,uid=process.getuid?.()}) {
 const sub=parts[0];
 // No arguments at all is the credential prompt (or the WeChat scan), which is the
 // caller's business. Anything else is answered here: a typo must not read as
 // "please type a secret".
 if(!sub) return false;
 if(!NAMES[platform]) throw Error('未知平台');
 const name=NAMES[platform],what=WHAT[platform];
 const action=SUBS[sub];
 if(!action) {notify(usage(platform),'error');return true;}
 // Reading the list is not a privileged operation: whoever is sitting at the terminal
 // can already read platforms.json. Adding to it is.
 if(action==='list') {
  if(parts.length>1) {notify(usage(platform),'error');return true;}
  try {
   const {owner,ids}=platformUsers(config,platform);
   notify(`当前名单：${ids.join('、')}（${owner} 是凭据里配置的账号，总能用，不用写进名单）。加账号把 ${what} 写进 platforms.json 的 ${platform} 段 user_ids 再重启服务；删账号用 /${name} deluser <${what}>。`,'info');
  } catch(e) {notify(`读不了名单：${e instanceof Error?e.message:'未知错误'}`,'error');}
  return true;
 }
 // Arity before permissions: a mistyped line is not a reason to run Pi as root.
 if(parts.length!==2) {notify(usage(platform),'error');return true;}
 if(uid!==0) {notify('请以管理员身份运行 Pi 后配置系统服务。','error');return true;}
 if(platform==='telegram' && !/^\d+$/.test(parts[1])) {notify(hint(platform),'error');return true;}
 const account=platform==='telegram' ? Number(parts[1]) : parts[1];
 try {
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
