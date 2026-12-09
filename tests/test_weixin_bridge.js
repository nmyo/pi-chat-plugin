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
