'use strict';
// Exercise the real gateway handler with external QQ HTTP/WebSocket and Pi RPC boundaries simulated.
const assert = require('node:assert/strict');
// Sourced from the bridge's wording so a copy edit is not a test hunt.
const UNKNOWN = '没有这个命令，发 /help 看看有哪些。';
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const vm = require('node:vm');
const fs = require('node:fs');
const APPROVAL_TITLE = JSON.parse(fs.readFileSync(__dirname+'/../shared/approval-protocol.json','utf8')).title;
const realRequire = require;
const {makeHttps} = require('./fake_https.js');
const replies = [];
const sockets = [];
let socket, child;
class FakeWebSocket {
  static OPEN = 1;
  constructor() { socket = this; this.handlers = {}; this.readyState = 1; sockets.push(this); }
  addEventListener(name, fn) { this.handlers[name] = fn; }
  send() {}
  message(data) { this.handlers.message({data: JSON.stringify(data)}); }
}
const fakeFs = {...fs, readFileSync(path, ...args) {
  if (path === '/etc/pi-telegram/platforms.json') return JSON.stringify({qq:{appid_file:'/fake/id',secret_file:'/fake/secret',user_openid_file:'/fake/owner',session_dir:'/tmp'}});
  if (path === '/fake/owner') return 'owner';
  if (path.startsWith('/fake/')) return 'dummy';
  return fs.readFileSync(path, ...args);
}};
function spawn() {
  child = new EventEmitter(); child.stdout = new PassThrough(); child.stdin = new PassThrough(); child.exitCode = null;
  child.kill = () => { child.exitCode = 0; child.emit('exit'); };
  // Record what the bridge writes so a test can tell which child a task reached.
  child.stdin.on('data', (b) => { child.written = (child.written || '') + b; });
  return child;
}
// What the bridge sent to a specific child process.
function newInputFor(proc) { return proc.written || ''; }
// The bridge sends through node:https, so the transport is faked at that module.
const https = makeHttps((options, body) => {
  const path = options.path || '';
  if (path.includes('getAppAccessToken')) return {body:{access_token:'fake',expires_in:3600}};
  if (path === '/gateway') return {body:{url:'wss://fake'}};
  replies.push(JSON.parse(body));
  return {body:{}};
});
// qq.js resolves commands.json from its own directory, so the sandbox must
// mirror the real one instead of the test file's.
const context = {__dirname: require('node:path').join(__dirname, '..', 'bridges'), require(name) { if(name==='fs') return fakeFs; if(name==='child_process') return {spawn,execFile(){}}; if(name==='https') return https; if(name.startsWith('.')) return realRequire(require('node:path').resolve(context.__dirname, name)); return realRequire(name); }, console, WebSocket:FakeWebSocket, AbortSignal, URL, setTimeout, clearTimeout, setInterval, clearInterval, process};
// The bridge resolves its config through lib/config.js, which reads the real
// environment. Point it at the fake platform record so the test never touches
// the host's credentials.
process.env.PI_BRIDGE_CONFIG = JSON.stringify({qq:{appid_file:'/fake/id',secret_file:'/fake/secret',user_openid_file:'/fake/owner',session_dir:'/tmp'}});
vm.runInNewContext(fs.readFileSync(__dirname+'/../bridges/qq.js','utf8'),context,{filename:'qq.js'});
const tick = () => new Promise(r=>setTimeout(r,20));
(async()=>{
  await tick();
  const send=(id,content,author='owner')=>socket.message({t:'C2C_MESSAGE_CREATE',d:{id,content,author:{user_openid:author}}});
  send('first','first task'); await tick(); assert.ok(child, 'first task starts Pi');
  child.stdout.write(JSON.stringify({type:'extension_ui_request',method:'confirm',title:APPROVAL_TITLE+'\n破坏性、提权、服务或外发操作需要确认。',id:'ui1',message:'test operation'})+'\n');
  await tick(); assert.ok(replies.some(r=>r.msg_id==='first' && r.content.includes('回复“同意/是/y”')), 'approval displayed');
  send('second','second task'); await tick();
  assert.ok(replies.some(r=>r.msg_id==='second' && r.content.includes('上一个任务还没结束')), 'second task gets busy response');
  let input=''; child.stdin.on('data', b=>{ input += b; });
  // A word decision consumes the single pending approval, so each word needs its own request.
  for (const [id, word] of [['deny','n'], ['deny2','否']]) {
    await tick();
    child.stdout.write(JSON.stringify({type:'extension_ui_request',method:'confirm',title:APPROVAL_TITLE,id:'ui-'+id,message:'second operation'}) + String.fromCharCode(10));
    await tick();
    send(id, word); await tick();
    assert.ok(replies.some(r => r.msg_id === id && r.content === '已拒绝。'), 'word "' + word + '" is acknowledged');
    // The decision reply must not be treated as a new task prompt.
    assert.ok(!new RegExp('"message":"' + word + '"').test(input), 'word "' + word + '" is not sent as a task');
  }
  assert.ok(replies.some(r => r.msg_id === 'first' && /回复“同意\/是\/y”/.test(r.content)), 'approval prompt lists accepted words');
  // An approval too large to show in one message is refused, and the reason reaches the user.
  child.stdout.write(JSON.stringify({type:'extension_ui_request',method:'confirm',title:APPROVAL_TITLE,id:'ui-big',message:'x'.repeat(2600)})+String.fromCharCode(10));
  await tick();
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10)); await tick();
  assert.ok(replies.some(r=>/无法处理|自动拒绝/.test(r.content)), 'undisplayable approval is reported');
  send('third','third task'); await tick(); assert.match(input,/third task/, 'new task accepted after completion');
  // Let the third task finish; only then is the channel idle. The busy flag clears
  // in a promise callback, so it is waited on rather than assumed after one tick.
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10));
  for (let i=0; i<40; i++) await tick();
  // The channel is idle now: /reload replaces the child, the service keeps running.
  const beforeReload = child;
  send('reload','/reload'); await tick(); await new Promise(r=>setTimeout(r,100));
  assert.ok(replies.some(r=>r.msg_id==='reload' && r.content.includes('会话已重新加载')), '/reload is answered: ' + JSON.stringify(replies.filter(r=>r.msg_id==='reload')));
  assert.notStrictEqual(child, beforeReload, '/reload starts a new child');
  assert.ok(beforeReload.exitCode !== null, '/reload stops the old child');
  assert.ok(!replies.some(r=>r.msg_id==='reload' && r.content === UNKNOWN), '/reload is not reported as unknown');
  let reloadInput=''; child.stdin.on('data', b=>{ reloadInput += b; });
  send('afterreload','after reload'); await tick();
  assert.match(reloadInput, /after reload/, 'the message after /reload reaches the new child');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10));
  for (let i=0; i<40; i++) await tick();
  send('failme','fail me'); await tick();
  const failedChild = child;
  failedChild.stdout.write(JSON.stringify({type:'response',id:'qq',success:false,error:'content is not iterable'})+String.fromCharCode(10));
  await tick();
  assert.ok(replies.some(r=>r.msg_id==='failme' && r.content.startsWith('这次没答上来：content is not iterable')), 'the failure reaches the user: ' + JSON.stringify(replies.filter(r=>r.msg_id==='failme')));
  send('afterfailure','after failure'); await tick();
  assert.notStrictEqual(child, failedChild, 'a failed turn discards the child so the next turn restarts');
  assert.ok(failedChild.exitCode !== null, 'the failed child is stopped, not just forgotten');
  // The message after the failure reached the replacement child, not the dead one.
  assert.ok(/after failure/.test(String(newInputFor(child))), 'the new turn reaches the new child: ' + JSON.stringify(newInputFor(child)));
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10)); await tick();
  // Media messages are downloaded then answered; a missing URL is refused locally.
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10)); await tick();
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'media2',content:'',attachments:[{url:'',size:10,content_type:'video',filename:'a.mp4'}],author:{user_openid:'owner'}}});
  await tick(); await tick();
  await new Promise(r=>setTimeout(r,50));
  assert.ok(replies.some(r=>r.msg_id==='media2' && r.content.includes('拿不到这个文件')), 'attachment without url is refused: ' + JSON.stringify(replies.filter(r=>r.msg_id==='media2')));
  assert.ok(!/"message":"已收到文件/.test(input), 'refused attachment is not sent to Pi');
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'media3',content:'',attachments:[{url:'https://example.invalid/v.mp4',size:2048,content_type:'video',filename:'v.mp4'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  const prompt = replies.find(r=>r.msg_id==='media3');
  assert.ok(prompt && /回复“处理 [0-9a-f]{8}”/.test(prompt.content), 'media asks for confirmation instead of downloading');
  assert.ok(!/"message":"已收到文件/.test(input), 'media is not downloaded before confirmation');
  // QQ reports media as a MIME type (image/jpeg, video/mp4) and plain tags for the
  // rest, so a bare equality check would label every photo and video as a file.
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'mime-img',content:'',attachments:[{url:'https://example.invalid/p.jpg',size:2048,content_type:'image/jpeg'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  const imgPrompt = replies.find(r=>r.msg_id==='mime-img');
  assert.ok(imgPrompt && imgPrompt.content.includes('收到图片'), 'image/jpeg is labelled an image: ' + (imgPrompt && imgPrompt.content));
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'mime-vid',content:'',attachments:[{url:'https://example.invalid/v.mp4',size:2048,content_type:'video/mp4'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  const vidPrompt = replies.find(r=>r.msg_id==='mime-vid');
  assert.ok(vidPrompt && vidPrompt.content.includes('收到视频'), 'video/mp4 is labelled a video: ' + (vidPrompt && vidPrompt.content));
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'tag-voice',content:'',attachments:[{url:'https://example.invalid/a.silk',size:2048,content_type:'voice'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  const voicePrompt = replies.find(r=>r.msg_id==='tag-voice');
  assert.ok(voicePrompt && voicePrompt.content.includes('收到语音'), 'voice tag is labelled voice: ' + (voicePrompt && voicePrompt.content));
  send('remind','1分钟后提醒我喝水'); await tick();
  assert.ok(!replies.some(r=>r.msg_id==='remind' && r.content === UNKNOWN), 'reminder is routed by the bridge');
  send('sched','/schedule once 2m 测试'); await tick();
  // A task is still running from the /schedule above and nothing has settled it,
  // so the channel is busy. /reload must refuse: replacing the child would discard
  // the running turn.
  const busyChild = child;
  send('busyreload','/reload'); await tick();
  assert.strictEqual(child, busyChild, '/reload must not replace a busy child');
  assert.strictEqual(busyChild.exitCode, null, 'the working child is not stopped');
  assert.ok(replies.some(r=>r.msg_id==='busyreload' && r.content.includes('上一个任务还没结束')), '/reload reports busy: ' + JSON.stringify(replies.filter(r=>r.msg_id==='busyreload')));
  assert.ok(!replies.some(r=>r.msg_id==='sched' && r.content === UNKNOWN), '/schedule is a known command');
  assert.ok(!replies.some(r=>r.msg_id==='sched' && r.content === UNKNOWN), '/schedule is a known command');
  send('help','/help'); await tick();
  assert.ok(replies.some(r=>r.msg_id==='help' && r.content.includes('/aimodel')), 'help lists commands');
  // Built-ins must be answered before the unknown-command check, or /help would be
  // reported as 无此命令 on one platform only.
  const qqSource = fs.readFileSync(__dirname+'/../bridges/qq.js','utf8');
  assert.ok(qqSource.indexOf("=== '/help'") < qqSource.indexOf("reply(d,'没有这个命令"), 'built-ins are answered before the unknown-command check');
  assert.ok(!replies.some(r=>r.msg_id==='help' && r.content === UNKNOWN), '/help is never reported as unknown');
  send('pathlike','/var/log 是什么'); await tick();
  assert.ok(!replies.some(r=>r.msg_id==='pathlike' && r.content === UNKNOWN), 'paths are not treated as commands');
  send('unknown','/nosuchcommand'); await tick();
  assert.ok(replies.some(r=>r.msg_id==='unknown' && r.content === UNKNOWN), 'unknown command is answered locally');
  assert.ok(!/"nosuchcommand"/.test(input), 'unknown command is not sent to Pi');
  child.kill(); console.log('QQ gateway busy/approval regression passed');
  const errorLogs=[]; const originalError=console.error; console.error=(...args)=>errorLogs.push(args.map(String).join(' '));
  context.process={...process, exit(){}};
  const originalFetch=context.fetch;
  context.fetch=async()=>{ const error=new Error('SECRET_MARKER'); error.stack='SECRET_STACK'; throw error; };
  socket.handlers.close({code:1006});
  await new Promise(r=>setTimeout(r,20));
  context.fetch=originalFetch;
  console.error=originalError;
  assert.ok(errorLogs.length>0, 'failure is reported');
  assert.ok(errorLogs.every(line=>!line.includes('SECRET_MARKER') && !line.includes('SECRET_STACK')), 'error text is not logged');
  console.log('QQ log redaction regression passed');
  process.exit(0);
})().catch(e=>{console.error(e); process.exitCode=1; if(child)child.kill();});
