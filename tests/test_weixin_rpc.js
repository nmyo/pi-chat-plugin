'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {PassThrough} = require('node:stream');
const {EventEmitter} = require('node:events');
const {WeixinPi, SEND_FILE_TITLE} = require('../bridges/weixin-rpc');
function child() { const p = new EventEmitter(); p.stdout = new PassThrough(); p.stdin = new PassThrough(); p.exitCode = null; p.kill = () => {}; return p; }
const tick = () => new Promise(resolve => setImmediate(resolve));
const replies=require('../shared/replies.json');
test('empty, failed and disconnected turns use shared replies',async()=>{
 const proc=child(),pi=new WeixinPi({spawn:()=>proc});
 const emit=e=>proc.stdout.write(JSON.stringify(e)+'\n');
 let result=pi.ask('empty');emit({type:'agent_settled'});assert.equal(await result,replies.empty_answer);
 result=pi.ask('error');emit({type:'message_end',message:{role:'assistant',errorMessage:'PRIVATE'}});emit({type:'agent_settled'});assert.equal(await result,replies.model_no_output);
 result=pi.ask('dead');proc.emit('exit');assert.equal(await result,replies.backend_down);pi.close();
});
test('RPC prompt returns settled assistant reply', async () => {
 const proc = child(), pi = new WeixinPi({spawn:()=>proc});
 const result = pi.ask('hello'); await tick();
 proc.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'world'}]}})+'\n');
 proc.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
 assert.equal(await result,'world'); pi.close();
});
test('/new requests a session switch over RPC and reports it', async () => {
 const proc=child(), input=[]; proc.stdin.on('data',x=>input.push(JSON.parse(String(x))));
 const pi=new WeixinPi({spawn:()=>proc});
 const result=pi.newSession(); await tick();
 assert.ok(input.some(e=>e.type==='new_session' && e.id==='weixin'), 'the switch is requested: '+JSON.stringify(input));
 proc.stdout.write(JSON.stringify({type:'response',id:'weixin',command:'new_session',success:true,data:{cancelled:false}})+'\n');
 assert.equal(await result,'已开始新会话。'); pi.close();
});
test('/model asks the child for the list and the switch', async () => {
 const proc=child(), input=[]; proc.stdin.on('data',x=>input.push(JSON.parse(String(x))));
 const pi=new WeixinPi({spawn:()=>proc});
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
 const pi=new WeixinPi({spawn:()=>proc});
 // A command is not a turn: the child answers it itself and never settles, so the
 // response event has to end the wait -- and must not be read as a dead child.
 const pending=pi.command({type:'set_thinking_level', level:'high'}); await tick();
 assert.ok(input.some(e=>e.type==='set_thinking_level'), 'the command reaches the child: '+JSON.stringify(input));
 proc.stdout.write(JSON.stringify({type:'response',id:'weixin',command:'set_thinking_level',success:true})+'\n');
 const event=await pending;
 assert.equal(event.success,true,'the raw answer is handed back');
 assert.equal(proc.exitCode,null); pi.close();
});
test('an idle child is handed back instead of staying resident', async () => {
  // Between conversations the child is only the Pi runtime's memory. The next
  // message starts a fresh one anyway, so an idle child has to go.
  const procs = [];
  const spawn = () => { const p = child(); p.kill = () => { p.exitCode = 0; p.emit('exit'); }; procs.push(p); return p; };
  const pi = new WeixinPi({spawn});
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

test('RPC forwards image blocks to Pi', async () => {
 const proc=child(), input=[];
 proc.stdin.on('data', x=>{ for(const line of String(x).trim().split('\n')) if(line) input.push(JSON.parse(line)); });
 const pi=new WeixinPi({spawn:()=>proc});
 const images=[{type:'image',data:'AAAA',mimeType:'image/png'}];
 const turn=pi.ask('看看这张图', images, {from_user_id:'owner',context_token:'ctx'});
 await tick();
 const prompt=input.find(e=>e.type==='prompt');
 assert.equal(prompt.message,'看看这张图');
 assert.deepEqual(prompt.images, images);
 proc.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'ok'}]}})+'\n');
 proc.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
 assert.equal(await turn,'ok'); pi.close();
});

test('send_file confirmation is answered by the bridge for the owning message', async () => {
 const proc=child(), input=[];
 proc.stdin.on('data', x=>{ for(const line of String(x).trim().split('\n')) if(line) input.push(JSON.parse(line)); });
 let fail=false; const seen=[];
 const pi=new WeixinPi({spawn:()=>proc, onSendFile: async (payload, msg) => { seen.push({payload,msg}); if(fail) throw Error('upload failed'); }});
 const ownerMsg={from_user_id:'owner',context_token:'ctx-send'};
 const turn=pi.ask('把文件发给我', [], ownerMsg);
 await tick();
 proc.stdout.write(JSON.stringify({type:'extension_ui_request',id:'ui-1',method:'confirm',title:SEND_FILE_TITLE,
   message:JSON.stringify({path:'/tmp/a.png',caption:'这是说明'})})+'\n');
 for(let i=0;i<50 && !input.some(e=>e.type==='extension_ui_response');i++) await tick();
 let response=input.find(e=>e.type==='extension_ui_response');
 assert.equal(response.id,'ui-1');
 assert.equal(response.confirmed,true);
 assert.deepEqual(seen[0].payload,{path:'/tmp/a.png',caption:'这是说明'});
 assert.equal(seen[0].msg,ownerMsg);
 fail=true;
 proc.stdout.write(JSON.stringify({type:'extension_ui_request',id:'ui-2',method:'confirm',title:SEND_FILE_TITLE,
   message:JSON.stringify({path:'/tmp/b.png',caption:''})})+'\n');
 for(let i=0;i<50 && !input.some(e=>e.id==='ui-2');i++) await tick();
 response=input.find(e=>e.id==='ui-2');
 assert.equal(response.confirmed,false,'a failed upload must not tell the model it sent the file');
 proc.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'done'}]}})+'\n');
 proc.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
 assert.equal(await turn,'done'); pi.close();
});

test('other extension confirmations are still not shown and are cancelled', async () => {
 const proc=child(), input=[];
 proc.stdin.on('data', x=>{ for(const line of String(x).trim().split('\n')) if(line) input.push(JSON.parse(line)); });
 const pi=new WeixinPi({spawn:()=>proc});
 const turn=pi.ask('需要确认吗');
 await tick();
 proc.stdout.write(JSON.stringify({type:'extension_ui_request',id:'ui-other',method:'confirm',title:'Delete file?',message:'sure?'})+'\n');
 const response=input.find(e=>e.type==='extension_ui_response');
 assert.equal(response.id,'ui-other'); assert.equal(response.cancelled,true);
 proc.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'answer'}]}})+'\n');
 proc.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
 const result=await turn;
 assert.match(result, /answer/);
 assert.ok(result.includes(replies.request_not_shown)); pi.close();
});
