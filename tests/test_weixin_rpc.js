'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {PassThrough} = require('node:stream');
const {EventEmitter} = require('node:events');
const {WeixinPi} = require('../bridges/weixin-rpc');
function child() { const p = new EventEmitter(); p.stdout = new PassThrough(); p.stdin = new PassThrough(); p.exitCode = null; p.kill = () => {}; return p; }
const tick = () => new Promise(resolve => setImmediate(resolve));
const replies=require('../shared/replies.json');
test('empty, failed and disconnected turns use shared replies',async()=>{
 const proc=child(),pi=new WeixinPi({spawn:()=>proc,sendApproval:async()=>{}});
 const emit=e=>proc.stdout.write(JSON.stringify(e)+'\n');
 let result=pi.ask('empty');emit({type:'agent_settled'});assert.equal(await result,replies.empty_answer);
 result=pi.ask('error');emit({type:'message_end',message:{role:'assistant',errorMessage:'PRIVATE'}});emit({type:'agent_settled'});assert.equal(await result,replies.model_no_output);
 result=pi.ask('dead');proc.emit('exit');assert.equal(await result,replies.backend_down);pi.close();
});
test('RPC prompt returns settled assistant reply', async () => {
 const proc = child(), pi = new WeixinPi({spawn:()=>proc, sendApproval:async()=>{}});
 const result = pi.ask('hello'); await tick();
 proc.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'world'}]}})+'\n');
 proc.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
 assert.equal(await result,'world'); pi.close();
});
test('/new requests a session switch over RPC and reports it', async () => {
 const proc=child(), input=[]; proc.stdin.on('data',x=>input.push(JSON.parse(String(x))));
 const pi=new WeixinPi({spawn:()=>proc,sendApproval:async()=>{}});
 const result=pi.newSession(); await tick();
 assert.ok(input.some(e=>e.type==='new_session' && e.id==='weixin'), 'the switch is requested: '+JSON.stringify(input));
 proc.stdout.write(JSON.stringify({type:'response',id:'weixin',command:'new_session',success:true,data:{cancelled:false}})+'\n');
 assert.equal(await result,'已开始新会话。'); pi.close();
});
test('/model asks the child for the list and the switch', async () => {
 const proc=child(), input=[]; proc.stdin.on('data',x=>input.push(JSON.parse(String(x))));
 const pi=new WeixinPi({spawn:()=>proc,sendApproval:async()=>{}});
 const snapshot=pi.modelSnapshot(); await tick();
 proc.stdout.write(JSON.stringify({type:'response',id:'weixin',command:'get_state',success:true,data:{model:{provider:'ccproxy',id:'m1'}}})+'\n');
 await tick();
 proc.stdout.write(JSON.stringify({type:'response',id:'weixin',command:'get_available_models',success:true,data:{models:[{provider:'ccproxy',id:'m1'},{provider:'ccproxy',id:'m2'}]}})+'\n');
 const listed=await snapshot;
 assert.equal(listed.current.id,'m1');
 assert.equal(listed.models.length,2,'the list comes from the child, not from a cached copy');
 const switched=pi.setModel('ccproxy','m2'); await tick();
 assert.ok(input.some(e=>e.type==='set_model' && e.provider==='ccproxy' && e.modelId==='m2'), 'the switch is asked for over RPC: '+JSON.stringify(input));
 proc.stdout.write(JSON.stringify({type:'response',id:'weixin',command:'set_model',success:true,data:{provider:'ccproxy',id:'m2'}})+'\n');
 assert.equal((await switched).success,true); pi.close();
});
test('a builtin command answer comes back raw and keeps the child', async () => {
 const proc=child(), input=[]; proc.stdin.on('data',x=>input.push(JSON.parse(String(x))));
 const pi=new WeixinPi({spawn:()=>proc,sendApproval:async()=>{}});
 // A command is not a turn: the child answers it itself and never settles, so the
 // response event has to end the wait -- and must not be read as a dead child.
 const pending=pi.command({type:'set_thinking_level', level:'high'}); await tick();
 assert.ok(input.some(e=>e.type==='set_thinking_level'), 'the command reaches the child: '+JSON.stringify(input));
 proc.stdout.write(JSON.stringify({type:'response',id:'weixin',command:'set_thinking_level',success:true})+'\n');
 const event=await pending;
 assert.equal(event.success,true,'the raw answer is handed back');
 assert.equal(proc.exitCode,null); pi.close();
});
test('微信审批超时后自动拒绝，迟到的同意无效',async t=>{
  const proc=child(), sent=[], input=[];
  proc.stdin.on('data',x=>input.push(JSON.parse(String(x))));
  const pi=new WeixinPi({spawn:()=>proc,sendApproval:async text=>sent.push(text)});
  t.after(()=>pi.close());
  t.mock.timers.enable({apis:['setTimeout']});
  const protocol=require('../shared/approval-protocol.json');
  const result=pi.ask('work'); await tick();
  proc.stdout.write(JSON.stringify({type:'extension_ui_request',method:'confirm',id:'late',title:protocol.title,message:'test'})+'\n');
  await tick(); t.mock.timers.tick(protocol.ttl_seconds*1000); await tick();
  assert.equal(sent[1],replies.approval_timeout);
  assert.equal(pi.decide('同意'),false);
  assert.equal(input.find(e=>e.type==='extension_ui_response').confirmed,false);
  proc.stdout.write(JSON.stringify({type:'agent_settled'})+'\n'); await result;
});
for (const [word, allowed] of [['同意',true],['否定',false],['y',true],['n',false],[' Y ',true],['N',false]]) {
  test('微信仅接受本次提示送达后的独立回复：'+word, async t=>{
    const proc=child(), input=[], sent=[];
    proc.stdin.on('data',x=>input.push(JSON.parse(String(x))));
    let deliver;
    const pi=new WeixinPi({spawn:()=>proc,sendApproval:text=>{
      sent.push(text);
      if(sent.length===1) return new Promise(resolve=>{deliver=resolve;});
    }});
    t.after(()=>pi.close());
    const result=pi.ask('do work'); await tick();
    const prompt=id=>proc.stdout.write(JSON.stringify({type:'extension_ui_request',method:'confirm',id,title:'需要你确认的操作（以 root 权限执行）',message:'操作详情'})+'\n');
    prompt('a'); await tick();
    assert.equal(pi.decide('y'),false);
    deliver(); await tick();
    assert.match(sent[0],/操作详情[\s\S]*同意.*y.*否定.*n/);
    assert.doesNotMatch(sent[0],/[0-9a-f]{12}/);
    for(const bad of ['yes','是','同意 0123456789ab','同意继续','y n','不反对']) assert.equal(pi.decide(bad),false);
    assert.equal(pi.decide('y',{create_time_ms:1}),false);
    assert.equal(pi.decide(word,{message_id:'one'}),true);
    assert.equal(pi.decide(word),false); await tick();
    assert.equal(sent[1],allowed ? replies.approval_given : replies.approval_denied);
    prompt('b'); await tick();
    assert.equal(pi.decide('y',{message_id:'one'}),false);
    assert.equal(pi.decide('n',{message_id:'two'}),true); await tick();
    assert.deepEqual(input.filter(e=>e.type==='extension_ui_response').map(e=>[e.id,e.confirmed]),[['a',allowed],['b',false]]);
    proc.stdout.write(JSON.stringify({type:'agent_settled'})+'\n'); await result;
  });
}
test('an idle child is handed back instead of staying resident', async () => {
  // Between conversations the child is only the Pi runtime's memory. The next
  // message starts a fresh one anyway, so an idle child has to go.
  const procs = [];
  const spawn = () => { const p = child(); p.kill = () => { p.exitCode = 0; p.emit('exit'); }; procs.push(p); return p; };
  const pi = new WeixinPi({spawn, sendApproval:async()=>{}});
  process.env.PI_CHILD_IDLE_MS = '80';
  const turn = pi.ask('hello'); await tick();
  procs[0].stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
  await turn;
  await new Promise(r=>setTimeout(r,250));
  assert.equal(procs[0].exitCode, 0, '空闲后子进程被结束，不再常驻');
  assert.equal(pi.proc, null, '桥接也不再握着那个子进程');
  const again = pi.ask('hi'); await tick();
  assert.equal(procs.length, 2, '下一条消息重新拉起子进程');
  procs[1].stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
  await again;
  delete process.env.PI_CHILD_IDLE_MS;
  pi.close();
});
