'use strict';
// The Pi child must receive provider credentials from the service environment
// so the model can authenticate, without the bridge reading or logging them.
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const vm = require('node:vm');
const fs = require('node:fs');
const realRequire = require;

let socket, childOptions;
class FakeWebSocket {
  static OPEN = 1;
  constructor() { socket = this; this.handlers = {}; this.readyState = 1; }
  addEventListener(n, f) { this.handlers[n] = f; }
  send() {}
  message(d) { this.handlers.message({data: JSON.stringify(d)}); }
}
function spawn(cmd, args, options) {
  childOptions = options;
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stdin = new PassThrough(); child.exitCode = null;
  child.kill = () => { child.exitCode = 0; child.emit('exit'); };
  return child;
}
const fakeFs = {...fs, readFileSync(p, ...a) {
  if (p === '/etc/pi-telegram/platforms.json') return JSON.stringify({qq:{appid_file:'/fake/id',secret_file:'/fake/secret',user_openid_file:'/fake/owner',session_dir:'/tmp'}});
  if (p.startsWith('/fake/')) return 'owner';
  return fs.readFileSync(p, ...a);
}};
const context = {__dirname, require(name) {
  if (name === 'fs') return fakeFs;
  if (name === 'child_process') return {spawn, execFile(){}};
  return realRequire(name);
}, console, WebSocket:FakeWebSocket, AbortSignal, setTimeout, clearTimeout, setInterval, clearInterval, process,
fetch:async (url, opts={}) => {
  if (url.includes('getAppAccessToken')) return {ok:true,json:async()=>({access_token:'fake',expires_in:3600})};
  if (url.endsWith('/gateway')) return {ok:true,json:async()=>({url:'wss://fake'})};
  return {ok:true,json:async()=>({})};
}};
process.env.DEEPSEEK_API_KEY = 'fake-credential-for-test';
vm.runInNewContext(fs.readFileSync(__dirname+'/qq.js','utf8'), context, {filename:'qq.js'});
const wait = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  await wait(60);
  socket.message({op:10, d:{heartbeat_interval:60000}});
  socket.message({t:'READY', d:{session_id:'s'}, s:1});
  socket.message({t:'C2C_MESSAGE_CREATE', d:{id:'m1', content:'hello', author:{user_openid:'owner'}}});
  await wait(60);
  assert.ok(childOptions, 'Pi child started');
  assert.equal(childOptions.env.DEEPSEEK_API_KEY, 'fake-credential-for-test', 'credential reaches the Pi child');
  assert.equal(childOptions.env.PI_APPROVAL_HOST_READY, '1');
  console.log('QQ credential pass-through regression passed');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
