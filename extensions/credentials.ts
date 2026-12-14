import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const require = createRequire(import.meta.url);
const { saveCredentials, terminalAllowed, preflightWeixin, registerWeixin, telegramUsers, addTelegramUser } = require('../lib/credentials.js');
const { config } = require('../lib/config.js');
const { secretInput } = require('../lib/secret-input.js');
const { createManager, preparePlatform } = require('../lib/service-manager.js');
const manager = createManager({root:join(dirname(fileURLToPath(import.meta.url)),'..'),node:config.node,python:config.python,config:config.platformConfig,agentDir:config.agentDir,stateDir:config.stateDir});
async function control(ctx: any, platform: string, action: string) {
 try { await manager.control(platform, action); ctx.ui.notify(`${platform} 服务${action === 'stop' ? '已停止' : '已启动'}。`, 'info'); }
 catch (e) { console.error('[credentials] 服务操作失败:', e instanceof Error ? e.name : '未知错误'); ctx.ui.notify(`${platform} 服务操作失败，请检查 systemd 和管理员权限。`, 'error'); }
}

async function secret(ctx: any, label: string): Promise<string | undefined> {
  return ctx.ui.custom((tui: any, theme: any, keys: any, done: (value?: string) => void) => {
    return secretInput(tui, theme, keys, done, label);
  });
}
export default function(pi: ExtensionAPI) {
 pi.registerCommand('wx',{description:'在本机终端扫码绑定微信',handler:async(args,ctx)=>{
  if(!terminalAllowed({mode:ctx.mode,stdinTTY:process.stdin.isTTY,stdoutTTY:process.stdout.isTTY,bridge:!!process.env.PI_PLATFORM})) {ctx.ui.notify('只能在本机交互终端设置凭据。','error');return;}
  if(['start','stop'].includes(args.trim())) {await control(ctx,'weixin',args.trim());return;}
  if(args.trim()) {ctx.ui.notify('请勿在命令参数中输入凭据。','error');return;}
  if(process.getuid?.() !== 0) {ctx.ui.notify('请以管理员身份运行 Pi 后配置系统服务。','error');return;}
  try { preparePlatform({platform:'weixin',file:config.platformConfig,stateDir:config.stateDir}); } catch(e) {console.error('[credentials] 平台配置失败:',e instanceof Error ? e.name : '未知错误');ctx.ui.notify('无法准备微信配置，请检查管理员权限。','error');return;}
  if(!await ctx.ui.confirm('扫码可能使现有微信绑定失效','请先停止微信桥接服务；确认继续扫码吗？')) return;
  let file: string | undefined;
  try {
   const agentDir=process.env.PI_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || join(homedir(),'.pi','agent');
   const dir=preflightWeixin({agentDir,config:config.platformConfig});
   const settings=JSON.parse(require('node:fs').readFileSync(config.platformConfig,'utf8'));
   const current=settings.weixin?.account_file;
   if(current && join(dir,require('node:path').basename(current))!==current) throw Error('现有微信账号不在统一凭据目录');
   file=current || join(dir,`weixin-${require('node:crypto').randomBytes(8).toString('hex')}.json`);
   const api=await import('../bridges/weixin-api.mjs');
   const {login}=require('../bridges/weixin-login.js');
   await login({file,api,replace:!!current,print:(message:string)=>ctx.ui.notify(message,'info'),input:async(prompt:string)=>await secret(ctx,prompt)});
   registerWeixin({agentDir,config:config.platformConfig,file});
   ctx.ui.notify('微信绑定已保存。','info');
   await control(ctx,'weixin','apply');
  } catch(e) {console.error('[credentials] 微信绑定失败:',e instanceof Error ? e.name : '未知错误');ctx.ui.notify(file && require('node:fs').existsSync(file) ? `扫码账号已保存但配置更新失败；请将微信 account_file 指向 ${file}，然后启动服务。` : '微信绑定失败，请检查网络及平台配置。','error');}
 }});
 for (const [command, platform] of [['qq','qq'],['tg','telegram']] as const) {
  pi.registerCommand(command,{description:'在本机终端设置平台凭据',handler:async (args,ctx)=>{
   if(!terminalAllowed({mode:ctx.mode,stdinTTY:process.stdin.isTTY,stdoutTTY:process.stdout.isTTY,bridge:!!process.env.PI_PLATFORM})) {ctx.ui.notify('只能在本机交互终端设置凭据。','error');return;}
   if(['start','stop'].includes(args.trim())) {await control(ctx,platform,args.trim());return;}
   // `/tg useradd <数字ID>`: who may talk to the bot, decided here rather than from a
   // chat message. The bridge drops unknown accounts, so a person who cannot run this
   // cannot let themselves in.
   const parts=args.trim().split(/\s+/).filter(Boolean);
   if(parts[0]==='useradd') {
    if(platform!=='telegram') {ctx.ui.notify('只有 Telegram 支持多账号，QQ 和微信是一个凭据一个身份。','error');return;}
    if(parts.length>2) {ctx.ui.notify('用法：/tg useradd <数字ID>，不带参数看当前名单。','error');return;}
    if(process.getuid?.() !== 0) {ctx.ui.notify('请以管理员身份运行 Pi 后配置系统服务。','error');return;}
    if(!parts[1]) {
     try {const {owner,ids}=telegramUsers(config.platformConfig);ctx.ui.notify(`当前名单：${ids.join('、')}（主人 ${owner}）。用法：/tg useradd <数字ID>`,'info');}
     catch(e) {ctx.ui.notify(`读不了名单：${e instanceof Error ? e.message : '未知错误'}。`,'error');}
     return;
    }
    if(!/^\d+$/.test(parts[1]) || !Number.isSafeInteger(Number(parts[1])) || Number(parts[1])<=0) {ctx.ui.notify('账号必须是数字用户 ID：让对方给机器人发一条消息，日志里会出现「忽略未授权账号 <数字>」，那个数字就是。','error');return;}
    try {
     const {added,ids}=addTelegramUser({config:config.platformConfig,account:Number(parts[1])});
     if(!added) {ctx.ui.notify(`${parts[1]} 已经在名单里了，不用重复添加。`,'info');return;}
     ctx.ui.notify(`已加入白名单：${parts[1]}，现在允许 ${ids.join('、')}。正在重启 telegram 服务让它生效。`,'info');
    } catch(e) {console.error('[credentials] 添加账号失败:',e instanceof Error?e.name:'未知错误');ctx.ui.notify('名单没写成，请检查平台配置和权限。','error');return;}
    await control(ctx,'telegram','apply');
    return;
   }
   if(args.trim()) {ctx.ui.notify('请勿将凭据写在命令参数中。','error');return;}
   if(process.getuid?.() !== 0) {ctx.ui.notify('请以管理员身份运行 Pi 后配置系统服务。','error');return;}
   try {
    preparePlatform({platform,file:config.platformConfig,stateDir:config.stateDir});
    const labels=platform==='qq'?['AppID','AppSecret','用户 openid']:['Bot token','用户数字 ID'];
    const values:string[]=[];
    for(const label of labels){const v=await secret(ctx,label);if(!v) {ctx.ui.notify('已取消设置。','info');return;}values.push(v);}
    const agentDir=process.env.PI_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || join(homedir(),'.pi','agent');
    saveCredentials({agentDir,config:config.platformConfig,platform,values:platform==='qq'?{appid:values[0],secret:values[1],owner:values[2]}:{token:values[0],userId:values[1]}});
    ctx.ui.notify('凭据已保存，正在应用。','info');
    await control(ctx,platform,'apply');
   } catch(e) {console.error('[credentials] 无法保存凭据:',e instanceof Error ? e.name : '未知错误');ctx.ui.notify('保存失败，请检查平台配置和凭据目录权限。','error');}
  }});
 }
}
