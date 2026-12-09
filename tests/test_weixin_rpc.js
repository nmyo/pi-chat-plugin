'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {PassThrough} = require('node:stream');
const {EventEmitter} = require('node:events');
const {WeixinPi} = require('../bridges/weixin-rpc');
function child() { const p = new EventEmitter(); p.stdout = new PassThrough(); p.stdin = new PassThrough(); p.exitCode = null; p.kill = () => {}; return p; }
const tick = () => new Promise(resolve => setImmediate(resolve));
test('RPC prompt returns settled assistant reply', async () => {
 const proc = child(), pi = new WeixinPi({spawn:()=>proc, sendApproval:async()=>{}});
 const result = pi.ask('hello'); await tick();
 proc.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'world'}]}})+'\n');
 proc.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
 assert.equal(await result,'world'); pi.close();
});
test('denial rejects the pending approval', async () => {
 const proc=child(), input=[]; proc.stdin.on('data',x=>input.push(JSON.parse(String(x))));
 const pi=new WeixinPi({spawn:()=>proc,sendApproval:async()=>{}});
 const result=pi.ask('do work'); await tick();
 proc.stdout.write(JSON.stringify({type:'extension_ui_request',method:'confirm',id:'deny',title:'需要你确认的操作（以 root 权限执行）',message:'操作详情'})+'\n');
 await tick(); assert.equal(pi.decide('拒绝'),true); await tick();
 assert.ok(input.some(e=>e.type==='extension_ui_response' && e.id==='deny' && e.confirmed===false));
 proc.stdout.write(JSON.stringify({type:'agent_settled'})+'\n'); await result; pi.close();
});
test('approval waits for owner decision and writes confirmation', async () => {
 const proc = child(), sent = [], input = []; proc.stdin.on('data', x=>input.push(JSON.parse(String(x))));
 const pi = new WeixinPi({spawn:()=>proc,sendApproval:async text=>sent.push(text)});
 const result = pi.ask('do work'); await tick();
 proc.stdout.write(JSON.stringify({type:'extension_ui_request',method:'confirm',id:'a',title:'需要你确认的操作（以 root 权限执行）',message:'操作详情'})+'\n');
 await tick(); assert.match(sent[0],/操作详情/); assert.equal(pi.decide('同意'),true); await tick();
 assert.ok(input.some(e=>e.type==='extension_ui_response' && e.id==='a' && e.confirmed));
 proc.stdout.write(JSON.stringify({type:'agent_settled'})+'\n'); await result; pi.close();
});
