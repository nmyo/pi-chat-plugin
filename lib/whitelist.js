'use strict';
// The terminal side of the whitelist: `/tg`, `/qq` and `/wx` share one parser so the
// three platforms cannot drift apart in what they accept or what they say.
// Kept out of the extension so it can be tested without a TUI or systemd.
const {platformUsers,removePlatformUser,weixinAccounts,removeWeixinAccount}=require('./credentials');
const NAMES={telegram:'tg',qq:'qq',weixin:'wx'};
const WHAT={telegram:'数字ID',qq:'openid',weixin:'账号ID'};
// Where the id in the log line comes from, per platform: the bridges all print the
// same wording, so the hint can too. Only the delete path gets far enough to need it
// -- an unknown account is either in the list or not, and the operator is asking so
// that they can find the id.
function hint(platform) {
 if(platform==='telegram') return '账号必须是数字用户 ID：让对方给机器人发一条消息，日志里会出现「忽略未授权账号 <数字>」，那个数字就是。';
 return `账号必须是对方在平台上的 ${WHAT[platform]}：让对方给机器人发一条消息，journalctl -u pi-${platform} 里会出现「忽略未授权账号 <id>」，那个就是。`;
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
 // WeChat has no list of people to fill in: adding a bot is one scan, so the helper
 // is not where an account is added and the wording must not suggest otherwise.
 if(platform==='weixin') {
  return `用法：/wx user 看已绑定的微信账号，/wx deluser <账号ID> 删一个机器人，/wx cancel 取消还没扫完的扫码，/wx start、/wx stop 控制服务。`
   +`加机器人不用子命令：直接发 /wx 扫码，扫一个就是一个新账号（一个微信账号对应一个机器人）。`
   +`凭据是交互输入的，不写在命令后面。`;
 }
 return `用法：/${name} user 看当前名单，/${name} deluser <${what}> 删账号，/${name} start、/${name} stop 控制服务。`
  +`加账号不用子命令：让对方私聊机器人，由主用户批准；也可把 ${what} 写进 platforms.json 里 ${platform} 段的 user_ids，再重启服务（见 docs/deployment.md 第 3 节）。`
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
   if(platform==='weixin') {
    const accounts=weixinAccounts(config);
    if(!accounts.length) {notify('还没有绑定微信账号：发 /wx 扫码绑定一个，一个账号就是一个机器人。','info');return true;}
    const named=accounts.map(entry=>entry.owner||`${entry.account_file}（账号文件读不出来）`);
    notify(`当前微信账号：${named.join('、')}。一个微信账号对应一个机器人，再加一个就再发一次 /wx 扫码；删掉用 /wx deluser <账号ID>。`,'info');
    return true;
   }
   const {owner,ids}=platformUsers(config,platform);
   notify(`当前名单：${ids.join('、')}（${owner} 是凭据里配置的账号，总能用，不用写进名单）。加账号让对方私聊机器人，由主用户批准；也可把 ${what} 写进 platforms.json 的 ${platform} 段 user_ids 再重启服务；删账号用 /${name} deluser <${what}>。`,'info');
  } catch(e) {notify(`读不了名单：${e instanceof Error?e.message:'未知错误'}`,'error');}
  return true;
 }
 // Arity before permissions: a mistyped line is not a reason to run Pi as root.
 if(parts.length!==2) {notify(usage(platform),'error');return true;}
 if(uid!==0) {notify('请以管理员身份运行 Pi 后配置系统服务。','error');return true;}
 if(platform==='weixin') {
  // 微信的“删一个”是删一整个机器人，不是一个名单条目；这里的 ID 是扫码那个微信账号
  // 的 ID，`/wx user` 能列出来，所以不靠日志找。
  if(!/^\S{1,128}$/.test(parts[1])) {notify('账号 ID 不能带空格或超过 128 个字符：发 /wx user 可以看已绑定的账号 ID。','error');return true;}
  // A WeChat bot is not a guest to remove from a list: taking it out removes a whole
  // account, so the message says how many are left and that the file stays.
  try {
   const {removed,owners,file}=removeWeixinAccount({config,account:parts[1]});
   if(!removed) {notify(`${parts[1]} 不在已绑定的微信账号里，本来就不用删。`,'info');return true;}
   notify(`已删除微信账号 ${parts[1]}，正在重启 pi-weixin 让它生效。账号文件 ${file} 还在，要一并删掉请自己确认后再删。`,'info');
  } catch(e) {
   const reason=e instanceof Error?e.message:'未知错误';
   notify(/最后一个微信账号/.test(reason)?reason:`删不掉：${reason}`,'error');
   return true;
  }
  await restart();
  return true;
 }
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
