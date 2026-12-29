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
const {poll}=require('./weixin-poll');
const {readAccounts}=require('../lib/weixin-accounts');
const {workerOf,prepareSessionDir,prepareUploadDir}=require('../lib/worker-dirs');
const {readCredential}=require('../lib/credentials');
const {ChatStates}=require('../lib/chat-state');
const modelCommand=require('../lib/model-command');
const builtinCommand=require('../lib/builtin-command');
const REPLIES=require('../shared/replies.json');
const weixinMedia=require('./weixin-media');
const ROOT=path.join(__dirname,'..');

// 一个微信账号就是一个机器人：这份账号文件带的是那次扫码得到的 token 和 owner，不
// 是"一个机器人服务的人名单"。所以这里一个账号建一个轮询、一个会话目录、一个子进程
// 池；配置里有几个账号就起几个，全都跑在同一个进程、同一个 systemd 单元里。
function errorCode(error) {
  const codes = [];
  for (const key of ['http','ret','errcode']) {
    if (Number.isSafeInteger(error?.[key])) codes.push(key+'='+error[key]);
  }
  return codes.length ? ' '+codes.join(' ') : '';
}

function openAccount(entry, {api, abort, number=1, worker}) {
  const account=JSON.parse(readCredential(config.agentDir,entry.account_file));
  if(typeof account.owner!=='string' || !account.owner || !account.token || !account.baseUrl) {
    throw Error(`微信账号文件 ${entry.account_file} 不完整，请在本机终端用 /wx 重新扫码绑定。`);
  }
  fs.mkdirSync(entry.state_dir,{recursive:true,mode:0o700});
  prepareSessionDir(entry.session_dir,{worker,stateDir:config.stateDir,sharedBase:path.join(config.stateDir,'weixin-sessions')});
  const uploadsDir=config.uploadsFor('weixin');
  prepareUploadDir(uploadsDir,{worker,stateDir:config.stateDir});
  // Two processes on one account would answer the same message twice and fight over
  // the cursor; the lock is per account, not per process.
  const release=acquire(entry.state_dir);
  const cursorPath=path.join(entry.state_dir,'cursor.json');
  const users=[account.owner];
  // The bot only ever talks to the account that scanned it, so every conversation is
  // that account and the pool holds one child. It stays a pool because closing and
  // replumbing the child is what /new and shutdown need.
  const states=new ChatStates({
    max:1,
    create:id=>{
      const chat={id,busy:false};
      chat.pi=new WeixinPi({
        spawn:()=>{
          const env=require('../lib/child-env').childEnv(true);
          // 这个 bot 的会话目录就写在账号条目里：同一个进程里的另一个 bot 有另一个。
          env.PI_SESSION_DIR=entry.session_dir;
          return spawn(config.node,[path.join(ROOT,'pi-launch.js'),'weixin'],{cwd:ROOT,detached:true,stdio:['pipe','pipe','ignore'],env});
        },
        onSendFile:async (payload,msg)=>{
          if(!authorized()) throw Error('当前账号未授权');
          const uploaded=await weixinMedia.uploadWeixinFile({api,account,filePath:payload.path,agentDir:config.agentDir,signal:abort.signal});
          const caption=typeof payload.caption==='string'?payload.caption.trim():'';
          if(caption) {
            for(const chunk of splitText(caption)) {
              try { await api.sendText(account,msg.from_user_id,msg.context_token,chunk,abort.signal); }
              catch(error) { trace(msg,'send=failed',error); }
            }
          }
          await api.sendItem(account,msg.from_user_id,msg.context_token,weixinMedia.buildMediaItem(uploaded),abort.signal);
          trace(msg,'send=accepted');
        },
      });
      return chat;
    },
    dispose:chat=>chat.pi.close(),
    active:chat=>chat.busy||Boolean(chat.pi.pending),
  });
  const stateOf=msg=>states.get(msg.from_user_id);
  // Only locally assigned numbers and fixed event labels enter the journal.
  const ids=new WeakMap();
  let sequence=0;
  const log=(event,error)=>console.error('[weixin] bot='+number+' '+event+errorCode(error));
  const trace=(msg,event,error)=>log('msg='+ids.get(msg)+' '+event,error);
  const send=async (msg,text)=>{
    for(const chunk of splitText(text)) {
      try {
        await api.sendText(account,msg.from_user_id,msg.context_token,chunk,abort.signal);
        trace(msg,'send=accepted');
      } catch (error) {
        trace(msg,'send=failed',error);
        throw error;
      }
    }
  };
  const authorized=()=>{
    if(abort.signal.aborted || !readAccounts(readSettings().weixin).some(item=>item.account_file===entry.account_file)) return false;
    const saved=JSON.parse(readCredential(config.agentDir,entry.account_file));
    return saved.owner===account.owner && saved.token===account.token;
  };
  async function exclusive(chat,run) {
    if(chat.busy) return REPLIES.busy;
    chat.busy=true;
    try { return await run(); } finally { chat.busy=false; }
  }
  const handler=createHandler({users,stateOf,authorized,trace,send,media:{
    receive:att=>weixinMedia.receiveWeixinMedia(att,{uploadsDir,gid:worker?.gid,signal:abort.signal}),
    analyze:(att,filePath)=>weixinMedia.analyzeWeixinMedia(att,filePath,{uploadsDir,python:config.python}),
  },status:async()=>{const {stdout}=await execFileAsync(config.python,[path.join(ROOT,'shared','status.py')],{timeout:10000});return stdout.trim();},ask:(text,msg,turn,images)=>{
    const chat=stateOf(msg);
    return api.withTyping(account,msg.from_user_id,msg.context_token,abort.signal,()=>
      turn.cancelled || !authorized() ? null : chat.pi.ask(text,images,msg));
  },newSession:async msg=>{
    const chat=stateOf(msg);
    // A switch mid-turn would drop the answer being waited for.
    return exclusive(chat,()=>chat.pi.newSession());
  },builtin:async (text,msg)=>{
    const chat=stateOf(msg);
    // Pi's builtin commands are the terminal's: the ones with an RPC equivalent are
    // answered here and the rest say so, so none of them reaches the model as a
    // task. A route that needs the child waits its turn like /model.
    const route=builtinCommand.route(text);
    if(!route) return null;
    const run=()=>builtinCommand.answer({replies:REPLIES,route,call:payload=>chat.pi.command(payload)});
    return route.action ? exclusive(chat,run) : run();
  },model:async (argument,msg)=>{
    const chat=stateOf(msg);
    // Same reason as /new: a switch mid-turn would change the model under the
    // answer that is still being waited for.
    return exclusive(chat,async()=>{
      const snapshot=await chat.pi.modelSnapshot();
      if(!snapshot) return REPLIES.backend_down;
      return modelCommand.answer({replies:REPLIES,snapshot,argument,setModel:(provider,id)=>chat.pi.setModel(provider,id)});
    });
  }});
  return {
    owner:account.owner,
    // 收消息、存光标、分发。账号之间唯一的共享是这个进程本身。
    run:()=>poll({account,cursorPath,api,onMessage:async msg=>{
      ids.set(msg,++sequence);
      trace(msg,'received');
      try {
        if(!authorized()) return trace(msg,'skip=inactive');
        await handler(msg);
      } catch {
        trace(msg,'dispatch=failed');
      }
    },abort,log}),
    close:()=>{try {for(const chat of states.all()) chat.pi.close();} finally {release();}},
  };
}

// `api` 和 `abort` 可以注入，测试才能在不开真实网络、不依赖信号的前提下走完整个启动
// 流程：这里最容易出错的地方恰恰是"配置里有三个账号时是不是三个都起来了"。
async function main({api: injectedApi, abort: injectedAbort} = {}) {
  const settings=readSettings(), platform=settings.weixin;
  let entries;
  try { entries=readAccounts(platform); }
  catch (error) { console.error(`[weixin] ${error.message}`); process.exitCode=1; return; }
  const api=injectedApi || await import('./weixin-api.mjs');
  const abort=injectedAbort || new AbortController();
  const servers=[];
  const worker=workerOf(platform);
  try {
    // Everything is opened before anything starts listening: an account whose file is
    // missing should stop the service from claiming it is ready, not leave the other
    // accounts half-served with a silent gap.
    for(const entry of entries) servers.push(openAccount(entry,{api,abort,number:servers.length+1,worker}));
  } catch (error) {
    for(const server of servers) server.close();
    console.error(`[weixin] ${error.message}`);
    process.exitCode=1;
    return;
  }
  console.log(`[weixin] 桥接已启动（${servers.length} 个账号）`);
  const loops=servers.map(server=>server.run());
  try { await Promise.all(loops); }
  finally {
    abort.abort();
    await Promise.allSettled(loops);
    for(const server of servers) server.close();
  }
}

if(require.main===module) {
  const abort=new AbortController();
  for(const signal of ['SIGTERM','SIGINT','SIGHUP']) process.once(signal,()=>abort.abort());
  main({abort}).catch(()=>{console.error('[weixin] 启动失败：请检查平台配置、账号文件和状态目录');process.exitCode=1;});
}
module.exports={main,openAccount};
