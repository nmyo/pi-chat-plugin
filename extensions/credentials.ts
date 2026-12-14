import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const require = createRequire(import.meta.url);
const { saveCredentials, terminalAllowed, preflightWeixin, registerWeixin } = require('../lib/credentials.js');
const { whitelistCommand, usage } = require('../lib/whitelist.js');
const { config } = require('../lib/config.js');
const { secretInput } = require('../lib/secret-input.js');
const { createManager, preparePlatform } = require('../lib/service-manager.js');
const manager = createManager({root:join(dirname(fileURLToPath(import.meta.url)),'..'),node:config.node,python:config.python,config:config.platformConfig,agentDir:config.agentDir,stateDir:config.stateDir});
async function control(ctx: any, platform: string, action: string) {
 try { await manager.control(platform, action); ctx.ui.notify(`${platform} 服务${action === 'stop' ? '已停止' : '已启动'}。`, 'info'); }
 catch (e) { console.error('[credentials] 服务操作失败:', e instanceof Error ? e.name : '未知错误'); ctx.ui.notify(`${platform} 服务操作失败，请检查 systemd 和管理员权限。`, 'error'); }
}

// Who may talk to a bot, decided here rather than from a chat message: the same
// commands that hold the credentials hold the whitelist. A person who cannot run
// these cannot let themselves in, and no guest sees a button that lets them.
async function whitelist(ctx: any, platform: string, parts: string[]): Promise<boolean> {
  return await whitelistCommand({
    platform, parts, config: config.platformConfig,
    notify: (message: string, level: 'info' | 'error') => ctx.ui.notify(message, level),
    restart: () => control(ctx, platform, 'apply'),
  });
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
  if(await whitelist(ctx,'weixin',args.trim().split(/\s+/).filter(Boolean))) return;
  // Backstop: whitelistCommand answers every non-empty argument, so reaching this
  // with arguments means the parser stopped recognising them. Say what the command
  // does and never treat the rest of the line as a credential.
  if(args.trim()) {ctx.ui.notify(usage('weixin'),'error');return;}
  if(process.getuid?.() !== 0) {ctx.ui.notify('请以管理员身份运行 Pi 后配置系统服务。','error');return;}
  try { preparePlatform({platform:'weixin',file:config.platformConfig,stateDir:config.stateDir}); } catch(e) {console.error('[credentials] 平台配置失败:',e instanceof Error ? e.name : '未知错误');ctx.ui.notify('无法准备微信配置，请检查管理员权限。','error');return;}
  if(!await ctx.ui.confirm('扫码会新增一个微信机器人','一个微信账号对应一个机器人：这次扫码得到的是一个新的账号，已有的账号继续照旧服务。继续扫码吗？')) return;
  let file: string | undefined;
  try {
   const agentDir=process.env.PI_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || join(homedir(),'.pi','agent');
   const dir=preflightWeixin({agentDir,config:config.platformConfig});
   // Every scan is a new bot and therefore a new account file. Reusing the old path
   // would overwrite the credentials of a bot that is still running.
   file=join(dir,`weixin-${require('node:crypto').randomBytes(8).toString('hex')}.json`);
   const api=await import('../bridges/weixin-api.mjs');
   const {login}=require('../bridges/weixin-login.js');
   await login({file,api,print:(message:string)=>ctx.ui.notify(message,'info'),input:async(prompt:string)=>await secret(ctx,prompt)});
   const {accounts}=registerWeixin({agentDir,config:config.platformConfig,file,stateDir:config.stateDir});
   ctx.ui.notify(`微信账号已保存，现在共 ${accounts} 个机器人。`,'info');
   await control(ctx,'weixin','apply');
  } catch(e) {console.error('[credentials] 微信绑定失败:',e instanceof Error ? e.name : '未知错误');ctx.ui.notify(file && require('node:fs').existsSync(file) ? `扫码账号已保存但配置更新失败；请把 ${file} 加进 platforms.json 的 weixin.accounts，然后重启服务。` : '微信绑定失败，请检查网络及平台配置。','error');}
 }});
 for (const [command, platform] of [['qq','qq'],['tg','telegram']] as const) {
  pi.registerCommand(command,{description:'在本机终端设置平台凭据',handler:async (args,ctx)=>{
   if(!terminalAllowed({mode:ctx.mode,stdinTTY:process.stdin.isTTY,stdoutTTY:process.stdout.isTTY,bridge:!!process.env.PI_PLATFORM})) {ctx.ui.notify('只能在本机交互终端设置凭据。','error');return;}
   if(['start','stop'].includes(args.trim())) {await control(ctx,platform,args.trim());return;}
   if(await whitelist(ctx,platform,args.trim().split(/\s+/).filter(Boolean))) return;
   if(args.trim()) {ctx.ui.notify(usage(platform),'error');return;}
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
