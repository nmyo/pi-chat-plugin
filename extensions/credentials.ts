import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { homedir } from 'node:os';

const require = createRequire(import.meta.url);
const { saveCredentials, terminalAllowed, preflightWeixin, registerWeixin } = require('../lib/credentials.js');
const { config } = require('../lib/config.js');

async function secret(ctx: any, label: string): Promise<string | undefined> {
  return ctx.ui.custom((tui: any, theme: any, keys: any, done: (value?: string) => void) => {
    let value = '';
    return {
      render: () => [theme.fg('accent', `${label}（输入不显示；回车确认，Esc 取消）`), '•'.repeat(Math.min(value.length, 40))],
      handleInput: (data: string) => {
        if (keys.matches(data, 'tui.select.cancel')) return done();
        if (keys.matches(data, 'tui.select.confirm')) return done(value);
        if (data === '\x7f' || data === '\b') value = Array.from(value).slice(0, -1).join('');
        else if (!/[\x00-\x1f\x7f]/.test(data)) value += data;
        tui.requestRender();
      },
      invalidate() {},
    };
  });
}
export default function(pi: ExtensionAPI) {
 pi.registerCommand('wx',{description:'在本机终端扫码绑定微信',handler:async(args,ctx)=>{
  if(!terminalAllowed({mode:ctx.mode,stdinTTY:process.stdin.isTTY,stdoutTTY:process.stdout.isTTY,bridge:!!process.env.PI_PLATFORM})) {ctx.ui.notify('只能在本机交互终端设置凭据。','error');return;}
  if(args.trim()) {ctx.ui.notify('请勿在命令参数中输入凭据。','error');return;}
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
   ctx.ui.notify('微信绑定已保存；请启动微信桥接服务。','info');
  } catch(e) {console.error('[credentials] 微信绑定失败:',e instanceof Error ? e.name : '未知错误');ctx.ui.notify(file && require('node:fs').existsSync(file) ? `扫码账号已保存但配置更新失败；请将微信 account_file 指向 ${file}，然后启动服务。` : '微信绑定失败，请检查网络及平台配置。','error');}
 }});
 for (const [command, platform] of [['qq','qq'],['tg','telegram']] as const) {
  pi.registerCommand(command,{description:'在本机终端设置平台凭据',handler:async (args,ctx)=>{
   if(!terminalAllowed({mode:ctx.mode,stdinTTY:process.stdin.isTTY,stdoutTTY:process.stdout.isTTY,bridge:!!process.env.PI_PLATFORM})) {ctx.ui.notify('只能在本机交互终端设置凭据。','error');return;}
   if(args.trim()) {ctx.ui.notify('请勿将凭据写在命令参数中。','error');return;}
   try {
    const labels=platform==='qq'?['AppID','AppSecret','用户 openid']:['Bot token','用户数字 ID'];
    const values:string[]=[];
    for(const label of labels){const v=await secret(ctx,label);if(!v) {ctx.ui.notify('已取消设置。','info');return;}values.push(v);}
    const agentDir=process.env.PI_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || join(homedir(),'.pi','agent');
    saveCredentials({agentDir,config:config.platformConfig,platform,values:platform==='qq'?{appid:values[0],secret:values[1],owner:values[2]}:{token:values[0],userId:values[1]}});
    ctx.ui.notify('凭据已保存；重启对应桥接服务后生效。','info');
   } catch(e) {console.error('[credentials] 无法保存凭据:',e instanceof Error ? e.name : '未知错误');ctx.ui.notify('保存失败，请检查平台配置和凭据目录权限。','error');}
  }});
 }
}
