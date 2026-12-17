import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const require = createRequire(import.meta.url);
const { saveCredentials, terminalAllowed, preflightWeixin, registerWeixin } = require('../lib/credentials.js');
const { whitelistCommand, usage } = require('../lib/whitelist.js');
// /reload keeps CommonJS modules cached. Refresh both the unit template and
// its runtime paths before constructing the service manager.
for (const file of ['node-runtime','config','service-manager','secret-input']) {
  delete require.cache[require.resolve('../lib/'+file+'.js')];
}
const { config } = require('../lib/config.js');
const { secretInput } = require('../lib/secret-input.js');
const { createManager, preparePlatform } = require('../lib/service-manager.js');
const manager = createManager({root:join(dirname(fileURLToPath(import.meta.url)),'..'),node:config.node,python:config.python,config:config.platformConfig,agentDir:config.agentDir,stateDir:config.stateDir});
async function control(ctx: any, platform: string, action: string) {
 try { await manager.control(platform, action); ctx.ui.notify(`${platform} 服务${action === 'stop' ? '已停止' : '已启动'}。`, 'info'); }
 catch (e) { console.error('[credentials] 服务操作失败:', e instanceof Error ? e.name : '未知错误'); ctx.ui.notify(`${platform} 服务操作失败，旧进程可能仍在运行。请立即检查 systemd，确认停止旧进程并重启，不能假定撤权已生效。`, 'error'); }
}

// Who may talk to a bot, decided here rather than from a chat message: the same
// commands that hold the credentials hold the whitelist. A person who cannot run
// these cannot let themselves in, and no guest sees a button that lets them.
async function whitelist(ctx: any, platform: string, parts: string[]): Promise<boolean> {
  return await whitelistCommand({
    platform, parts, config: config.platformConfig, agentDir: config.agentDir,
    notify: (message: string, level: 'info' | 'error') => ctx.ui.notify(message, level),
    restart: () => control(ctx, platform, 'apply'),
  });
}

async function secret(ctx: any, label: string, signal?: AbortSignal, visible = false): Promise<string | undefined> {
  return ctx.ui.custom((tui: any, theme: any, keys: any, done: (value?: string) => void) => {
    const cancel = () => done();
    if (signal?.aborted) queueMicrotask(cancel);
    else signal?.addEventListener('abort', cancel, {once:true});
    return secretInput(tui, theme, keys, (value?: string) => {
      signal?.removeEventListener('abort', cancel);
      done(value);
    }, label, visible);
  });
}

async function pairOwner(ctx: any, appId: string, secret: string): Promise<string | undefined> {
  const {pairQQ,PAIR_MINUTES} = require('../lib/qq-pair.js');
  const result = await ctx.ui.custom((tui: any, theme: any, keys: any, done: any) => {
    const controller = new AbortController();
    const {signal} = controller;
    let message = '';
    const finish = (result: any) => {
      if (signal.aborted) return;
      controller.abort();
      done(result);
    };
    void pairQQ({appId,secret,signal,onReady(text: string) {
      message = text;
      tui.requestRender();
    }}).then((owner: string) => finish({owner}), (err: Error) => finish({error:err.message==='expired'?'配对码已过期，请重新执行 /qq。':'QQ 连接失败，请检查凭据、网络和机器人网关权限。若已在运行，请先执行 /qq stop。'}));
    return {
      render(width: number) {
        const lines = message ? ['用管理员 QQ 私聊机器人，发送整行：',message,`${PAIR_MINUTES} 分钟内有效，勿发群聊或转发。`] : ['正在连接 QQ 机器人…'];
        return [...lines,'Esc 取消'].flatMap(line => {
          const rows = [];
          let row = '', used = 0;
          for (const ch of line) {
            const size = ch.charCodeAt(0)>127 ? 2 : 1;
            if (used+size>width) {rows.push(row);row='';used=0;}
            if (size<=width) {row+=ch;used+=size;}
          }
          rows.push(row);
          return rows.map(s=>theme.fg(line===message?'accent':'muted',s));
        });
      },
      handleInput(data: string) { if (keys.matches(data,'tui.select.cancel')) finish({}); },
      invalidate() {}, dispose() {controller.abort();},
    };
  });
  if (!result?.owner) {
    ctx.ui.notify(result?.error || '已取消配对，未保存凭据。',result?.error?'error':'info');
    return;
  }
  if (await ctx.ui.confirm('确认绑定 QQ 唯一管理员？','仅当刚才是你本人私聊发送配对码时确认。确认后将保存凭据并替换原管理员。')) return result.owner;
  ctx.ui.notify('已取消配对，未保存凭据。','info');
}

// 扫码是一个后台任务：链接一拿到就挂到输入框上方，命令本身立刻返回。等一次扫码不
// 该锁住终端——不扫就放着，继续干别的；要收摊发 /wx cancel。链接在 widget 里，比
// 一闪而过的通知更容易找回。
const scan: { controller?: AbortController } = {};
const SCAN_WIDGET = 'wx-scan';
function scanWidget(ctx: any, lines: string[] | undefined) { ctx.ui.setWidget?.(SCAN_WIDGET, lines); }
async function runScan(ctx: any, { agentDir, dir }: { agentDir: string; dir: string }) {
  // Pi /reload 不清除 createRequire 的缓存。只刷新扫码模块，让提示和轮询使用同一版代码。
  const loginPath = require.resolve('../bridges/weixin-login.js');
  delete require.cache[loginPath];
  const { login, SCAN_WINDOW_MS, SCAN_TIMEOUT } = require(loginPath);
  // Every scan is a new bot and therefore a new account file. Reusing the old path
  // would overwrite the credentials of a bot that is still running.
  const file = join(dir, `weixin-${require('node:crypto').randomBytes(8).toString('hex')}.json`);
  const controller = new AbortController();
  scan.controller = controller;
  const note = `等待微信扫码（最多等待 ${Math.round(SCAN_WINDOW_MS / 60000)} 分钟）。`;
  let link = '';
  const show = () => scanWidget(ctx, [note, link ? `扫码链接：${link}` : '正在获取扫码链接…', '不扫码不影响继续使用；取消用 /wx cancel。']);
  try {
    show();
    ctx.ui.notify('扫码链接会显示在输入框上方，可继续使用 Pi。取消请用 /wx cancel。', 'info');
    const api = await import('../bridges/weixin-api.mjs');
    if (controller.signal.aborted) throw Error('扫码已取消');
    await login({ file, api, signal: controller.signal, onLink: (value: string) => { link = value; show(); }, print: () => {}, input: (prompt: string, signal: AbortSignal) => secret(ctx, prompt, signal) });
    const { accounts } = registerWeixin({ agentDir, config: config.platformConfig, file, stateDir: config.stateDir });
    ctx.ui.notify(`微信账号已保存，现在共 ${accounts} 个机器人。`, 'info');
    // 账号已落盘，重启服务期间不再接受取消。
  } catch (e) {
    const reason = e instanceof Error ? e.message : '未知错误';
    // 取消和超时是预期结局，不是故障；只有真的坏了才写 console 给排查的人看。
    if (controller.signal.aborted) ctx.ui.notify('已取消扫码，没有保存账号。', 'info');
    else if (reason === SCAN_TIMEOUT) ctx.ui.notify(SCAN_TIMEOUT, 'info');
    else {
      console.error('[credentials] 微信绑定失败:', e instanceof Error ? e.name : '未知错误');
      ctx.ui.notify(require('node:fs').existsSync(file) ? `扫码账号已保存但配置更新失败；请把 ${file} 加进 platforms.json 的 weixin.accounts，然后重启服务。` : '微信绑定失败，请检查网络及平台配置。', 'error');
    }
    return;
  } finally {
    if (scan.controller === controller) scan.controller = undefined;
    scanWidget(ctx, undefined);
  }
  await control(ctx, 'weixin', 'apply');
}
export default function(pi: ExtensionAPI) {
 pi.registerCommand('wx',{description:'在本机终端扫码绑定微信',handler:async(args,ctx)=>{
  if(!terminalAllowed({mode:ctx.mode,stdinTTY:process.stdin.isTTY,stdoutTTY:process.stdout.isTTY,bridge:!!process.env.PI_PLATFORM})) {ctx.ui.notify('只能在本机交互终端设置凭据。','error');return;}
  // 取消要在名单解析之前答：`cancel` 不是一个账号，也不该让用法把等待中的扫码
  // 一直挂在那里。
  if(args.trim()==='cancel') {
   if(!scan.controller) {ctx.ui.notify('现在没有在等待扫码。','info');return;}
   scan.controller.abort();
   return;
  }
  if(['start','stop'].includes(args.trim())) {await control(ctx,'weixin',args.trim());return;}
  if(await whitelist(ctx,'weixin',args.trim().split(/\s+/).filter(Boolean))) return;
  // Backstop: whitelistCommand answers every non-empty argument, so reaching this
  // with arguments means the parser stopped recognising them. Say what the command
  // does and never treat the rest of the line as a credential.
  if(args.trim()) {ctx.ui.notify(usage('weixin'),'error');return;}
  if(scan.controller) {ctx.ui.notify('已经在等待扫码：链接在输入框上方，扫码期间可以继续用 Pi；取消用 /wx cancel。','info');return;}
  if(process.getuid?.() !== 0) {ctx.ui.notify('请以管理员身份运行 Pi 后配置系统服务。','error');return;}
  try { preparePlatform({platform:'weixin',file:config.platformConfig,stateDir:config.stateDir}); } catch(e) {console.error('[credentials] 平台配置失败:',e instanceof Error ? e.name : '未知错误');ctx.ui.notify('无法准备微信配置，请检查管理员权限。','error');return;}
  if(!await ctx.ui.confirm('扫码会新增一个微信机器人','一个微信账号对应一个机器人：这次扫码得到的是一个新的账号，已有的账号继续照旧服务。继续扫码吗？')) return;
  if(scan.controller) {ctx.ui.notify('已经在等待扫码，取消请用 /wx cancel。','info');return;}
  // 扫码交给后台：handler 立刻返回，链接挂在输入框上方，终端继续可用。结果和收尾
  // 由 runScan 自己负责，这一次命令不等任何网络请求。
  const agentDir=process.env.PI_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || join(homedir(),'.pi','agent');
  let dir: string;
  try { dir=preflightWeixin({agentDir,config:config.platformConfig}); }
  catch(e) {console.error('[credentials] 微信配置不可用:',e instanceof Error?e.name:'未知错误');ctx.ui.notify('无法准备微信配置，请检查管理员权限。','error');return;}
  // 兜底：内部已经处理了已知失败，这里只接住不该发生的异常，不让它变成 unhandled
  // rejection 把 Pi 的日志弄脏。
  void runScan(ctx,{agentDir,dir}).catch(e=>console.error('[credentials] 微信扫码任务失败:',e instanceof Error?e.name:'未知错误'));
 }});
 for (const [command, platform] of [['qq','qq'],['tg','telegram']] as const) {
  pi.registerCommand(command,{description:'在本机终端设置平台凭据',handler:async (args,ctx)=>{
   if(!terminalAllowed({mode:ctx.mode,stdinTTY:process.stdin.isTTY,stdoutTTY:process.stdout.isTTY,bridge:!!process.env.PI_PLATFORM})) {ctx.ui.notify('只能在本机交互终端设置凭据。','error');return;}
   if(['start','stop'].includes(args.trim())) {await control(ctx,platform,args.trim());return;}
   if(await whitelist(ctx,platform,args.trim().split(/\s+/).filter(Boolean))) return;
   if(args.trim()) {ctx.ui.notify(usage(platform),'error');return;}
   if(process.getuid?.() !== 0) {ctx.ui.notify('请以管理员身份运行 Pi 后配置系统服务。','error');return;}
   try {
    const fields = platform === 'qq'
      ? [{label:'AppID',visible:true}, {label:'AppSecret'}]
      : [{label:'Bot token'}, {label:'用户数字 ID',visible:true}];
    const values:string[]=[];
    for (const [i, field] of fields.entries()) {
      const title = `${i+1}/${fields.length} ${platform==='qq'?'QQ':'Telegram'} · ${field.label}`;
      const v = await secret(ctx,title,undefined,field.visible);
      if (!v) {ctx.ui.notify('已取消设置。','info');return;}
      values.push(v);
    }
    const agentDir=process.env.PI_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || join(homedir(),'.pi','agent');
    const owner = platform==='qq' ? await pairOwner(ctx,values[0],values[1]) : undefined;
    if (platform==='qq' && !owner) return;
    preparePlatform({platform,file:config.platformConfig,stateDir:config.stateDir});
    saveCredentials({agentDir,config:config.platformConfig,platform,values:platform==='qq'?{appid:values[0],secret:values[1],owner}:{token:values[0],userId:values[1]}});
    ctx.ui.notify('凭据已保存，正在应用。','info');
    await control(ctx,platform,'apply');
   } catch(e) {console.error('[credentials] 无法保存凭据:',e instanceof Error ? e.name : '未知错误');ctx.ui.notify('保存失败，请检查平台配置和凭据目录权限。','error');}
  }});
 }
}
