'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {spawn,execFile}=require('node:child_process');
const {promisify}=require('node:util');
const execFileAsync=promisify(execFile);
const {config,readSettings}=require('../lib/config');
const {createHandler,splitText}=require('./weixin-core');
const {WeixinPi}=require('./weixin-rpc');
const {acquire}=require('./weixin-lock');
const {validateCredentialPath}=require('../lib/credentials');
const {allowedUsers, chatToken, ChatStates}=require('../lib/chat-state');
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
  const abort=new AbortController(); const active=new Set();
  // One account is reachable by several people; the owner stays allowed without
  // being listed, so a single-account install keeps its configuration.
  let users;
  try { users=allowedUsers(platform,account.owner,'weixin'); }
  catch (error) { console.error(`[weixin] ${error.message}`); process.exitCode=1; return; }
  const MULTI=users.length>1;
  // One child, one session directory and one busy flag per conversation. Held at
  // module level they were shared: a second account resumed the first account's
  // conversation, and its message was refused while that turn ran.
  const states=new ChatStates({
    max:3,
    create:id=>{
      const chat={id,busy:false,context:undefined,prompted:false};
      chat.pi=new WeixinPi({
        spawn:()=>{
          const env={...process.env};
          // One account keeps the old flat session directory, including the
          // conversation it already has.
          if(MULTI) env.PI_CHAT_USER=chatToken(id);
          return spawn(config.node,[path.join(ROOT,'pi-launch.js'),'weixin'],{cwd:ROOT,stdio:['pipe','pipe','ignore'],env});
        },
        // The prompt belongs to the conversation that started the turn: it goes back
        // to that chat, and only that chat can answer it.
        sendApproval:async text=>{chat.prompted=true;if(!chat.context) throw Error('no context');await send(chat.context,text);},
      });
      return chat;
    },
    dispose:chat=>chat.pi.close(),
    // A child with a request in flight owns the answer someone is waiting for.
    active:chat=>chat.busy||Boolean(chat.pi.pending||chat.pi.approval),
  });
  const stateOf=msg=>states.get(msg.from_user_id);
  const send=async (msg,text)=>{ for(const chunk of splitText(text)) await api.sendText(account,msg.from_user_id,msg.context_token,chunk,abort.signal); };
  const unknownAccounts=new Set();
  const handler=createHandler({users,unknown:id=>{
    // One line per unknown account, id only: the journal is read by whoever sets the
    // host up, and the id is what they need to add to user_ids.
    if(unknownAccounts.has(id)) return;
    unknownAccounts.add(id);
    console.error(`[weixin] 忽略未授权账号 ${id}`);
  },decide:(text,msg)=>stateOf(msg).pi.decide(text),send,prompted:msg=>stateOf(msg).prompted,status:async()=>{const {stdout}=await execFileAsync(config.python,[path.join(ROOT,'shared','status.py')],{timeout:10000});return stdout.trim();},ask:async (text,msg)=>{
    const chat=stateOf(msg);
    if(chat.busy) return REPLIES.busy;
    chat.busy=true; chat.context=msg; chat.prompted=false;
    try { return await api.withTyping(account,msg.from_user_id,msg.context_token,abort.signal,()=>chat.pi.ask(text)); }
    finally {chat.context=undefined;chat.busy=false;}
  },newSession:async msg=>{
    const chat=stateOf(msg);
    // A switch mid-turn would drop the answer being waited for.
    if(chat.busy) return REPLIES.busy;
    return chat.pi.newSession();
  },builtin:async (text,msg)=>{
    const chat=stateOf(msg);
    // Pi's builtin commands are the terminal's: the ones with an RPC equivalent are
    // answered here and the rest say so, so none of them reaches the model as a
    // task. A route that needs the child waits its turn like /model.
    const route=builtinCommand.route(text);
    if(!route) return null;
    if(route.action&&chat.busy) return REPLIES.busy;
    return builtinCommand.answer({replies:REPLIES,route,call:payload=>chat.pi.command(payload)});
  },model:async (argument,msg)=>{
    const chat=stateOf(msg);
    // Same reason as /new: a switch mid-turn would change the model under the
    // answer that is still being waited for.
    if(chat.busy) return REPLIES.busy;
    const snapshot=await chat.pi.modelSnapshot();
    if(!snapshot) return REPLIES.backend_down;
    return modelCommand.answer({replies:REPLIES,snapshot,argument,setModel:(provider,id)=>chat.pi.setModel(provider,id)});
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
  } finally {abort.abort();for(const chat of states.all()) chat.pi.close();await Promise.allSettled([...active]);release();}
}
if(require.main===module) main().catch(()=>{console.error('[weixin] 启动失败：请检查平台配置、账号文件和状态目录');process.exitCode=1;});
module.exports={main};
