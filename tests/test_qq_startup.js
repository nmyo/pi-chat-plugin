'use strict';
// Startup retry contract: a transient connection failure must retry instead of
// terminating the process, a permanent rejection must exit, and logs stay fixed text.
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const vm = require('node:vm');
const fs = require('node:fs');
const realRequire = require;
const path = require('node:path');
const agent = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'qq-agent-'));
const credentials = path.join(agent, 'chat-bridge', 'credentials');
fs.mkdirSync(credentials, {recursive:true, mode:0o700});
for (const name of ['id','secret','owner']) fs.writeFileSync(path.join(credentials,name),'owner',{mode:0o600});
process.env.PI_AGENT_DIR = agent;
const qqConfig = {qq:{appid_file:path.join(credentials,'id'),secret_file:path.join(credentials,'secret'),user_openid_file:path.join(credentials,'owner'),session_dir:path.join(agent,'sessions')}};
const {makeHttps} = require('./fake_https.js');

const logs = [];
let exits = 0;
let attempts = 0;
const sockets = [];
class FakeWebSocket {
  static OPEN = 1;
  constructor() { this.handlers = {}; this.readyState = 1; this.sent = []; sockets.push(this); }
  addEventListener(n, f) { this.handlers[n] = f; }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; this.handlers.close({code:1000, wasClean:true, reason:''}); }
  ready() { this.handlers.message({data: JSON.stringify({op:10, d:{heartbeat_interval:60000}})}); this.handlers.message({data: JSON.stringify({t:'READY', d:{session_id:'s'}, s:1})}); }
}
function spawn() {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stdin = new PassThrough(); child.exitCode = null;
  child.kill = () => { child.exitCode = 0; child.emit('exit'); };
  return child;
}
const fakeFs = {...fs, readFileSync(p, ...a) {
  if (p === '/etc/pi-chat-bridge/platforms.json') return JSON.stringify({qq:{appid_file:'/fake/id',secret_file:'/fake/secret',user_openid_file:'/fake/owner',session_dir:'/tmp'}});
  if (p.startsWith('/fake/')) return 'owner';
  return fs.readFileSync(p, ...a);
}};
let failMode = 'transient';
const https = makeHttps((options) => {
  const path = options.path || '';
  if (path.includes('getAppAccessToken')) {
    attempts++;
    if (failMode === 'transient') throw new Error('SECRET_MARKER');
    return {body:{access_token:'fake',expires_in:3600}};
  }
  if (path === '/gateway') return {body:{url:'wss://fake'}};
  return {body:{}};
});
// qq.js resolves commands.json from its own directory, so the sandbox must
// mirror the real one instead of the test file's.
const context = {__dirname: require('node:path').join(__dirname, '..', 'bridges'), require(name) {
  if (name === 'fs') return fakeFs;
  if (name === 'child_process') return {spawn, execFile(){}};
  if (name === 'https') return https;
  if (name.startsWith('.')) return realRequire(require('node:path').resolve(context.__dirname, name));
  return realRequire(name);
}, console:{log(){}, error:(...a)=>logs.push(a.map(String).join(' '))}, WebSocket:FakeWebSocket, AbortSignal, URL, setTimeout, clearTimeout, setInterval, clearInterval,
process:{...process, exit(code){ exits++; throw new Error('exit:'+code); }}};
// The bridge resolves its config through lib/config.js, which reads the real
// environment. Point it at the fake platform record so the test never touches
// the host's credentials.
process.env.PI_BRIDGE_CONFIG = JSON.stringify(qqConfig);
vm.runInNewContext(fs.readFileSync(__dirname+'/../bridges/qq.js','utf8'), context, {filename:'qq.js'});
const wait = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  await wait(2500);
  assert.ok(attempts >= 2, 'transient startup failure retries');
  assert.equal(exits, 0, 'transient failure does not exit');
  assert.ok(logs.every(l => !l.includes('SECRET_MARKER')), 'failure text is not logged');
  failMode = 'ok';
  await wait(2500);
  assert.ok(sockets.length >= 1, 'gateway connects after recovery');
  sockets.at(-1).ready();
  const first = sockets.at(-1);
  first.handlers.message({data:JSON.stringify({s:42, t:'IGNORED'})});
  first.handlers.close({code:4009,wasClean:true,reason:'expired'});
  await wait(1300);
  const resumed = sockets.at(-1);
  assert.notEqual(resumed, first, 'a new connection is opened after close');
  resumed.handlers.message({data:JSON.stringify({op:10, d:{heartbeat_interval:60000}})});
  assert.equal(resumed.sent[0].op, 6, 'a known session is resumed');
  assert.equal(resumed.sent[0].d.seq, 42, 'resume uses the latest sequence');
  resumed.handlers.message({data:JSON.stringify({op:9})});
  await wait(1300);
  const fresh = sockets.at(-1);
  assert.notEqual(fresh, resumed, 'invalid session reconnects');
  fresh.handlers.message({data:JSON.stringify({op:10, d:{heartbeat_interval:60000}})});
  assert.equal(fresh.sent[0].op, 2, 'an invalid session identifies afresh');
  fresh.handlers.message({data:JSON.stringify({t:'READY',d:{session_id:'new'},s:10})});
  fresh.handlers.close({code:4007,wasClean:true,reason:''});
  await wait(1300);
  const badSeq = sockets.at(-1);
  badSeq.handlers.message({data:JSON.stringify({op:10,d:{heartbeat_interval:60000}})});
  assert.equal(badSeq.sent[0].op, 2, 'invalid sequence requires fresh identify');
  badSeq.handlers.message({data:JSON.stringify({t:'READY',d:{session_id:'next'},s:11})});
  badSeq.handlers.close({code:4006,wasClean:true,reason:''});
  await wait(1300);
  const badSession = sockets.at(-1);
  badSession.handlers.message({data:JSON.stringify({op:10,d:{heartbeat_interval:60000}})});
  assert.equal(badSession.sent[0].op, 2, 'invalid session id requires fresh identify');
  const count = sockets.length;
  badSession.handlers.close({code:4915,wasClean:true,reason:''});
  await wait(1300);
  assert.equal(sockets.length, count, 'a banned bot must not reconnect');
  assert.ok(logs.some(line=>line.includes('请检查机器人配置')), 'permanent refusal says what to do');
  console.log('QQ startup retry and reconnect regression passed');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
