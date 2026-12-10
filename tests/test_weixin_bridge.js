'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHandler} = require('../bridges/weixin-core.js');

test('only authorized private text reaches Pi and reply goes to sender', async () => {
  const prompts = [], replies = [];
  const handle = createHandler({owner:'owner', ask:async text => { prompts.push(text); return 'answer'; }, send:async (msg, text) => replies.push([msg.from_user_id, text])});
  const msg = {from_user_id:'owner', message_type:1, context_token:'ctx', item_list:[{type:1,text_item:{text:'hello'}}]};
  await handle({...msg, from_user_id:'intruder'});
  await handle({...msg, group_id:'group'});
  await handle(msg);
  assert.deepEqual(prompts,['hello']);
  assert.deepEqual(replies,[['owner','answer']]);
});

test('approval replies can be delivered while a task is running', async () => {
 let resolve; const decisions=[];
 const handle=createHandler({owner:'owner', ask:()=>new Promise(r=>{resolve=r;}), send:async()=>{}, decide:text=>{decisions.push(text);return text==='同意';}});
 const msg={from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text:'do work'}}]};
 const first=handle(msg); await handle({...msg,item_list:[{type:1,text_item:{text:'同意'}}]});
 assert.ok(decisions.includes('同意')); resolve('done'); await first;
});

test('/new switches the session instead of asking the model', async () => {
  let asked=false, switched=0; const replies=[];
  const handle=createHandler({owner:'owner',ask:async()=>{asked=true;return 'answer';},send:async (_msg,text)=>replies.push(text),newSession:async()=>{switched+=1;return '已开始新会话。';}});
  await handle({from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text:'/new'}}]});
  assert.equal(asked,false); assert.equal(switched,1); assert.deepEqual(replies,['已开始新会话。']);
});

test('/model is answered by the bridge, not sent to Pi', async () => {
  let asked=false; const replies=[];
  const handle=createHandler({owner:'owner',ask:async()=>{asked=true;return 'answer';},send:async (_msg,text)=>replies.push(text),model:async argument=>`argument=${argument}`});
  const text = value => ({from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text:value}}]});
  await handle(text('/model 2'));
  await handle(text('/model'));
  assert.equal(asked,false, 'a model command never reaches the model');
  assert.deepEqual(replies,['argument=2','argument=']);
});

test('a Pi builtin is answered through the builtin route, not the model', async () => {
  let asked=false; const seen=[], replies=[];
  const handle=createHandler({owner:'owner',ask:async()=>{asked=true;return 'answer';},send:async (_msg,text)=>replies.push(text),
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
  const handle=createHandler({owner:'owner',ask:async value=>{asked.push(value);},send:async()=>{},builtin:async text=>text.startsWith('/thinking')?'思考等级':null});
  const text = value => ({from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text:value}}]});
  await handle(text('帮我看看 /thinking 是什么'));
  assert.deepEqual(asked,['帮我看看 /thinking 是什么']);
});

test('a word that only starts with /model still reaches the model', async () => {
  let asked='';
  const handle=createHandler({owner:'owner',ask:async value=>{asked=value;},send:async()=>{},model:async ()=>{throw new Error('must not run');}});
  await handle({from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text:'/modelling 是什么'}}]});
  assert.equal(asked,'/modelling 是什么');
});

test('status command runs locally without invoking model', async () => {
 let asked=false; const replies=[];
 const handle=createHandler({owner:'owner',ask:async()=>{asked=true;},send:async (_msg,text)=>replies.push(text),status:async()=> 'CPU 10%'});
 await handle({from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:1,text_item:{text:'/status'}}]});
 assert.equal(asked,false); assert.deepEqual(replies,['CPU 10%']);
});

test('empty or unsupported content never reaches Pi', async () => {
  let ran = false;
  const handle = createHandler({owner:'owner',ask:async () => {ran=true;},send:async()=>{}});
  await handle({from_user_id:'owner',message_type:1,context_token:'ctx',item_list:[{type:2}]});
  assert.equal(ran,false);
});
