'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHandler, splitText} = require('../bridges/weixin-core.js');

test('only authorized private text reaches Pi and reply goes to sender', async () => {
  const prompts = [], replies = [];
  const handle = createHandler({users:['owner'], ask:async text => { prompts.push(text); return 'answer'; }, send:async (msg, text) => replies.push([msg.from_user_id, text])});
  const msg = {from_user_id:'owner', message_type:1, context_token:'ctx', item_list:[{type:1,text_item:{text:'hello'}}]};
  await handle({...msg, from_user_id:'intruder'});
  await handle({...msg, group_id:'group'});
  await handle(msg);
  assert.deepEqual(prompts,['hello']);
  assert.deepEqual(replies,[['owner','answer']]);
});

test('a bot answers the account that scanned it, and only that one', async () => {
  // 微信不是“一个机器人一份名单”：一个账号对应一个机器人，桥接传进来的 users 就是
  // 那个账号的 owner。所以第二个人在这里不是“名单里没写”，而是根本没这个机器人——
  // 要服务他就得再扫一次码，那是另一个账号、另一个进程内的另一套状态。
  const prompts = [], replies = [];
  const handle = createHandler({users:['wxid_owner'], ask:async (text, msg) => {
    prompts.push(text); return 'answer for ' + msg.from_user_id;
  }, send:async (msg, text) => replies.push([msg.from_user_id, text])});
  const msg = from => ({from_user_id:from, message_type:1, context_token:'ctx-' + from, item_list:[{type:1, text_item:{text:'hello'}}]});
  await handle(msg('wxid_owner'));
  await handle(msg('wxid_guest'));
  assert.deepEqual(prompts, ['hello'], 'the scanned account is the only one served');
  assert.deepEqual(replies, [['wxid_owner', 'answer for wxid_owner']]);
});

test('an account that is not the scanned one is dropped and its id is reported once', async () => {
  // The journal gets the id because that is the only way the operator learns that
  // somebody else's account is talking to this bot; there is no whitelist to add it
  // to -- the fix is a second scan, not a config edit.
  const seen = [], asked = [];
  const handle = createHandler({users:['owner'], ask:async text => asked.push(text), send:async()=>{}, unknown:id => seen.push(id)});
  const msg = from => ({from_user_id:from, message_type:1, context_token:'ctx', item_list:[{type:1, text_item:{text:'hello'}}]});
  await handle(msg('stranger'));
  await handle(msg('stranger'));
  await handle(msg('owner'));
  assert.deepEqual(asked, ['hello'], 'only the listed account reaches Pi');
  assert.deepEqual(seen, ['stranger', 'stranger'], 'the core reports each message; the bridge dedupes the log line');
});

test('an approval answer is only a decision for the chat that was asked', async () => {
  // Date: the decision callback sees the message, so another id answering "同意"
  // cannot approve the owner's command -- the decision is keyed by the chat.
  const decisions = [];
  const handle = createHandler({users:['owner', 'guest'], ask:async () => new Promise(() => {}), send:async()=>{},
    decide:(text, msg) => { decisions.push([msg.from_user_id, text]); return text === '同意'; }});
  const msg = (from, text) => ({from_user_id:from, message_type:1, context_token:'ctx', item_list:[{type:1, text_item:{text}}]});
  // The owner's turn is left running: that is when a guest could try to answer it.
  const running = handle(msg('owner', 'do work'));
  await handle(msg('guest', '同意'));
  void running;
  // decide() is asked about every message (it is what lets "同意" skip the model),
  // so the point is that each call carries the chat it came from.
  assert.deepEqual(decisions, [['owner', 'do work'], ['guest', '同意']], 'the decision is taken with the chat it came from');
});

test('没有待审批时，快捷回复不启动模型',async()=>{
  const sent=[];
  const handle=createHandler({users:['owner'],ask:async()=>assert.fail('unexpected model task'),send:async(_,text)=>sent.push(text)});
  for(const text of ['同意','否定','Y','n']) await handle({from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text}}]});
  assert.deepEqual(sent,Array(4).fill(require('../shared/replies.json').approval_none));
});

test('approval replies can be delivered while a task is running', async () => {
 let resolve; const decisions=[];
 const handle=createHandler({users:['owner'], ask:()=>new Promise(r=>{resolve=r;}), send:async()=>{}, decide:text=>{decisions.push(text);return text==='同意';}});
 const msg={from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text:'do work'}}]};
 const first=handle(msg); await handle({...msg,item_list:[{type:1,text_item:{text:'同意'}}]});
 assert.ok(decisions.includes('同意')); resolve('done'); await first;
});

test('/new switches the session instead of asking the model', async () => {
  let asked=false, switched=0; const replies=[];
  const handle=createHandler({users:['owner'],ask:async()=>{asked=true;return 'answer';},send:async (_msg,text)=>replies.push(text),newSession:async()=>{switched+=1;return '已开始新会话。';}});
  await handle({from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text:'/new'}}]});
  assert.equal(asked,false); assert.equal(switched,1); assert.deepEqual(replies,['已开始新会话。']);
});

test('/model is answered by the bridge, not sent to Pi', async () => {
  let asked=false; const replies=[];
  const handle=createHandler({users:['owner'],ask:async()=>{asked=true;return 'answer';},send:async (_msg,text)=>replies.push(text),model:async argument=>`argument=${argument}`});
  const text = value => ({from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text:value}}]});
  await handle(text('/model 2'));
  await handle(text('/model'));
  assert.equal(asked,false, 'a model command never reaches the model');
  assert.deepEqual(replies,['argument=2','argument=']);
});

test('a Pi builtin is answered through the builtin route, not the model', async () => {
  let asked=false; const seen=[], replies=[];
  const handle=createHandler({users:['owner'],ask:async()=>{asked=true;return 'answer';},send:async (_msg,text)=>replies.push(text),
    builtin:async text=>{seen.push(text);return text==='/thinking'?'思考等级是 medium。':text==='/quit'?'/quit 只能在本机 Pi 终端里用，聊天里做不到。':null;}});
  const text = value => ({from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text:value}}]});
  await handle(text('/thinking'));
  await handle(text('/quit'));
  assert.equal(asked,false, 'a builtin command never reaches the model as a task');
  assert.deepEqual(seen,['/thinking','/quit']);
  assert.deepEqual(replies,['思考等级是 medium。','/quit 只能在本机 Pi 终端里用，聊天里做不到。']);
});

test('a builtin route that answers nothing leaves an ordinary message for the model', async () => {
  const asked=[];
  const handle=createHandler({users:['owner'],ask:async value=>{asked.push(value);},send:async()=>{},builtin:async text=>text.startsWith('/thinking')?'思考等级':null});
  const text = value => ({from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text:value}}]});
  await handle(text('帮我看看 /thinking 是什么'));
  assert.deepEqual(asked,['帮我看看 /thinking 是什么']);
});

test('a word that only starts with /model still reaches the model', async () => {
  // `/model推荐什么` is not the command: the name has to end there. It is not a
  // command at all (the tail is not a command name), so it stays an ordinary
  // message instead of being answered with either the model list or 没有这个命令.
  let asked='';
  const handle=createHandler({users:['owner'],ask:async value=>{asked=value;},send:async()=>{},model:async ()=>{throw new Error('must not run');}});
  await handle({from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text:'/model推荐什么'}}]});
  assert.equal(asked,'/model推荐什么');
});

test('status command runs locally without invoking model', async () => {
 let asked=false; const replies=[];
 const handle=createHandler({users:['owner'],ask:async()=>{asked=true;},send:async (_msg,text)=>replies.push(text),status:async()=> 'CPU 10%'});
 await handle({from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text:'/status'}}]});
 assert.equal(asked,false); assert.deepEqual(replies,['CPU 10%']);
});

test('empty or unsupported content never reaches Pi', async () => {
  let ran = false;
  const handle = createHandler({users:['owner'],ask:async () => {ran=true;},send:async()=>{}});
  await handle({from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:2}]});
  assert.equal(ran,false);
});

test('a command this bridge does not have is answered here, not handed to the model', async () => {
  // Before this, `/restart` and `/help` reached the model as a task: an agent with
  // the bash tool was asked to interpret a command, and `/help` got an invented
  // command list. The other two bridges answer 没有这个命令 locally.
  const asked = [], replies = [];
  const handle = createHandler({users:['owner'],ask:async value=>{asked.push(value);return 'answer';},send:async(_msg,text)=>replies.push(text),builtin:async()=>null});
  const text = value => ({from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text:value}}]});
  for (const command of ['/help', '/start', '/update', '/restart', '/schedule once 5m x', '/help me']) {
    await handle(text(command));
  }
  assert.deepEqual(asked, [], 'no command reached the model: ' + JSON.stringify(asked));
  assert.equal(replies.length, 6, 'each one is answered');
  for (const reply of replies) assert.match(reply, /微信不支持这个命令/, 'the answer explains the command is unavailable: ' + reply);
  // Paths and ordinary text are not commands and still reach the model.
  await handle(text('/etc/hosts 是什么'));
  assert.deepEqual(asked, ['/etc/hosts 是什么']);
});

// A long turn has to say it is still running: WeChat's "typing" state only shows
// inside the open conversation, so a bridge that is working and one that died look
// the same from a pocket. The wording and offsets come from shared/.
const REPLIES = require('../shared/replies.json');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const turn = ms => async () => { await sleep(ms); return 'answer'; };
const askMsg = text => ({from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text}}]});

async function progressRun({turnMs, delays = ['50', '150'], prompted = () => false}) {
  process.env.PI_PROGRESS_MS = delays[0];
  process.env.PI_PROGRESS_REMIND_MS = delays[1];
  const sent = [];
  const handle = createHandler({users:['owner'], ask:turn(turnMs), send:async (_msg, text) => sent.push(text), prompted});
  try { await handle(askMsg('slow work')); } finally {
    delete process.env.PI_PROGRESS_MS; delete process.env.PI_PROGRESS_REMIND_MS;
  }
  return sent;
}

test('a long turn sends both progress lines, then the answer', async () => {
  assert.deepEqual(await progressRun({turnMs:500}), [REPLIES.progress_notice, REPLIES.progress_remind, 'answer']);
});

test('a turn that finishes first stays quiet', async () => {
  assert.deepEqual(await progressRun({turnMs:30, delays:['400', '800']}), ['answer']);
});

test('an approval prompt replaces the progress lines', async () => {
  assert.deepEqual(await progressRun({turnMs:500, prompted:() => true}), ['answer']);
});

// 一个表情是四个 UTF-8 字节，但两个 UTF-16 单元：按单元切会把一半留在上一段、
// 一半留在下一段，微信那边收到的就是两个乱码。
const lone = s => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

test('分段的长度按字算，表情不会被切成两半', () => {
  // 开头一个 ASCII 字让后面每个表情都跨在奇数位上：3000 个单元的位置正好落在
  // 某个表情中间，按单元切就一定会出现半个表情。
  const text = 'a' + '😀'.repeat(4000);
  const chunks = splitText(text);
  assert.ok(chunks.length >= 2, '这段文本本来就该分段');
  assert.equal(chunks.join(''), text, '拼回去必须一字不差');
  for (const chunk of chunks) {
    assert.equal(lone(chunk), false, '没有孤立的代理对: ' + JSON.stringify(chunk.slice(-2)));
    assert.ok(Array.from(chunk).length <= 3000, '每段不超过平台上限');
  }
});

test('短消息原样一段发出，不分段也不截断', () => {
  assert.deepEqual(splitText('在'), ['在']);
  assert.deepEqual(splitText('a'.repeat(3000)), ['a'.repeat(3000)]);
});
