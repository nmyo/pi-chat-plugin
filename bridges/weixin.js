'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {spawn,execFile}=require('node:child_process');
const {promisify}=require('node:util');
const execFileAsync=promisify(execFile);
const {config,readSettings}=require('../lib/config');
const {createHandler}=require('./weixin-core');
const {WeixinPi}=require('./weixin-rpc');
const {acquire}=require('./weixin-lock');
const {validateCredentialPath}=require('../lib/credentials');
const modelCommand=require('../lib/model-command');
const builtinCommand=require('../lib/builtin-command');
const REPLIES=require('../shared/replies.json');
const ROOT=path.join(__dirname,'..');
async function main() {
  const settings=readSettings(), platform=settings.weixin;
  if(!platform?.account_file || !platform?.session_dir || !platform?.state_dir) throw Error('微信配置缺少 account_file、session_dir 或 state_dir，请查阅 README。');
  const account=JSON.parse(fs.readFileSync(validateCredentialPath(config.agentDir,platform.account_file),'utf8'));
  if(!account.owner || !account.token || !account.baseUrl) throw Error('微信账号文件不完整，请先扫码绑定。');
  fs.mkdirSync(platform.state_dir,{recursive:true,mode:0o700});
  const cursorPath=path.join(platform.state_dir,'cursor.json');
  const api=await import('./weixin-api.mjs');
  const release=acquire(platform.state_dir);
  const abort=new AbortController(); let context, busy=false, prompted=false; const active=new Set();
  const send=async (msg,text)=>{ for(let i=0;i<text.length;i+=3000) await api.sendText(account,account.owner,msg.context_token,text.slice(i,i+3000),abort.signal); };
  const pi=new WeixinPi({spawn:()=>spawn(config.node,[path.join(ROOT,'pi-launch.js'),'weixin'],{cwd:ROOT,stdio:['pipe','pipe','ignore'],env:process.env}),sendApproval:async text=>{prompted=true;if(!context) throw Error('no context');await send(context,text);}});
  const handler=createHandler({owner:account.owner,decide:text=>pi.decide(text),send,prompted:()=>prompted,status:async()=>{const {stdout}=await execFileAsync(config.python,[path.join(ROOT,'shared','status.py')],{timeout:10000});return stdout.trim();},ask:async (text,msg)=>{
    if(busy) return '任务正在处理中，请稍后再试。';
    busy=true; context=msg; prompted=false;
    try { return await api.withTyping(account,account.owner,msg.context_token,abort.signal,()=>pi.ask(text)); }
    finally {context=undefined;busy=false;}
  },newSession:async()=>{
    // A switch mid-turn would drop the answer being waited for.
    if(busy) return '任务正在处理中，请稍后再试。';
    return pi.newSession();
  },builtin:async text=>{
    // Pi's builtin commands are the terminal's: the ones with an RPC equivalent are
    // answered here and the rest say so, so none of them reaches the model as a
    // task. A route that needs the child waits its turn like /model.
    const route=builtinCommand.route(text);
    if(!route) return null;
    if(route.action&&busy) return '任务正在处理中，请稍后再试。';
    return builtinCommand.answer({replies:REPLIES,route,call:payload=>pi.command(payload)});
  },model:async argument=>{
    // Same reason as /new: a switch mid-turn would change the model under the
    // answer that is still being waited for.
    if(busy) return '任务正在处理中，请稍后再试。';
    const snapshot=await pi.modelSnapshot();
    if(!snapshot) return REPLIES.backend_down;
    return modelCommand.answer({replies:REPLIES,snapshot,argument,setModel:(provider,id)=>pi.setModel(provider,id)});
  }});
  for(const signal of ['SIGTERM','SIGINT','SIGHUP']) process.once(signal,()=>abort.abort());
  let cursor='';
  try {
    try {cursor=JSON.parse(fs.readFileSync(cursorPath,'utf8')).cursor||'';} catch(e) {if(e.code!=='ENOENT') throw e;}
    console.log('[weixin] 桥接已启动');
    while(!abort.signal.aborted) {
      let batch;
      try {batch=await api.getUpdates(account,cursor,abort.signal);} catch {if(abort.signal.aborted) break; console.error('[weixin] 接收失败，5 秒后重试'); await new Promise(resolve=>setTimeout(resolve,5000));continue;}
      if(typeof batch.get_updates_buf==='string') {const tmp=path.join(platform.state_dir,`cursor.${process.pid}.tmp`);fs.writeFileSync(tmp,JSON.stringify({cursor:batch.get_updates_buf}),{mode:0o600,flag:'wx'});fs.renameSync(tmp,cursorPath);cursor=batch.get_updates_buf;}
      for(const msg of batch.msgs||[]) {const task=handler(msg).catch(()=>console.error('[weixin] 消息处理或回复失败'));active.add(task);task.finally(()=>active.delete(task));}
    }
  } finally {abort.abort();pi.close();await Promise.allSettled([...active]);release();}
}
if(require.main===module) main().catch(()=>{console.error('[weixin] 启动失败：请检查平台配置、账号文件和状态目录');process.exitCode=1;});
module.exports={main};
