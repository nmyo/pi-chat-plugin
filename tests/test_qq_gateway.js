'use strict';
// Exercise the real gateway handler with external QQ HTTP/WebSocket and Pi RPC boundaries simulated.
const assert = require('node:assert/strict');
// Sourced from the bridge's wording so a copy edit is not a test hunt.
const UNKNOWN = '没有这个命令，发 /help 看看有哪些。';
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const vm = require('node:vm');
const fs = require('node:fs');
const REPLIES = JSON.parse(fs.readFileSync(__dirname+'/../shared/replies.json','utf8'));
const realRequire = require;
const realQQMedia = realRequire(__dirname + '/../bridges/qq-media.js');
const qqUploadCalls = [];
const qqMediaStub = {
  ...realQQMedia,
  uploadQQFile: async options => {
    qqUploadCalls.push(options);
    return {fileInfo: 'FILE_INFO_TEST', ttl: 3600, fileUuid: 'file-uuid', filename: 'clip.mp4', fileType: 2, size: 9};
  },
};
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
// Downloads write real files, so the uploads directory must be writable. It is a
// temp directory, never the host's state dir -- but not under os.tmpdir(): the
// bridge refuses a download when the free space is under 2GB, and /tmp is a 484MB
// tmpfs on this host, so every media test would be testing the refusal instead of
// the download. The home directory is on the same filesystem as the state dir.
const uploadsRoot = fs.mkdtempSync(require('node:os').homedir() + '/.qq-gateway-test-');
process.env.PI_BRIDGE_UPLOADS_DIR = uploadsRoot;
process.env.PI_BRIDGE_STATE_DIR = require('node:path').join(uploadsRoot,'state');
const path = require('node:path');
const credentials = path.join(uploadsRoot,'chat-bridge','credentials');
fs.mkdirSync(credentials,{recursive:true,mode:0o700});
for (const [name,value] of [['id','dummy'],['secret','dummy'],['owner','owner']]) fs.writeFileSync(path.join(credentials,name),value,{mode:0o600});
process.env.PI_AGENT_DIR = uploadsRoot;
const {chatToken} = require(__dirname + '/../lib/chat-state.js');
const qqConfig = {qq:{appid_file:path.join(credentials,'id'),secret_file:path.join(credentials,'secret'),user_openid_file:path.join(credentials,'owner'),session_dir:uploadsRoot}};
// The oversized-image case writes a 21MB file, and /tmp is a small tmpfs here, so a
// run that left it behind made the next run fail with ENOSPC. Removed on every exit
// path, including a failed assertion.
const cleanupUploads = () => { try { fs.rmSync(uploadsRoot, {recursive: true, force: true}); } catch {} };
process.on('exit', cleanupUploads);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { cleanupUploads(); process.exit(1); });
// Downloads land in a real temp directory, so reads from it must reach the real
// filesystem instead of the config stubs below.
const fakeFs = {...fs, readFileSync(path, ...args) {
  if (path === '/etc/pi-chat-bridge/platforms.json') return JSON.stringify({qq:{appid_file:'/fake/id',secret_file:'/fake/secret',user_openid_file:'/fake/owner',session_dir:'/tmp'}});
  if (String(path).endsWith('/shared/media-prompts.json')) {
    const prompts = JSON.parse(fs.readFileSync(path, 'utf8'));
    prompts.solver_too_large = '图片超过 {mb}MB，请压缩后重发。';
    return JSON.stringify(prompts);
  }
  if (String(path).endsWith('/commands.json')) {
    const catalog = JSON.parse(fs.readFileSync(path, 'utf8'));
    catalog.schedule_pattern = catalog.schedule_pattern.replace('提醒我|', '叫我|提醒我|');
    return JSON.stringify(catalog);
  }
  if (path === '/fake/owner') return 'owner';
  if (path.startsWith('/fake/')) return 'dummy';
  return fs.readFileSync(path, ...args);
}};
// 剩余空间要按下载落地的那个文件系统算：upload 目录可能在另一个挂载点上，根分区的
// 空闲空间说明不了它。这里只记录查到哪儿，判断交给断言。
const statfsCalls = [];
fakeFs.statfsSync = (target, ...rest) => { statfsCalls.push(String(target)); return fs.statfsSync(target, ...rest); };

function spawn() {
  child = new EventEmitter(); child.stdout = new PassThrough(); child.stdin = new PassThrough(); child.exitCode = null;
  child.kill = () => { child.exitCode = 0; child.emit('exit'); };
  // Record what the bridge writes so a test can tell which child a task reached.
  child.stdin.on('data', (b) => { child.written = (child.written || '') + b; });
  // /model asks the child for the list and the switch itself; a stub that never
  // answers would leave the command waiting for its timeout. /new stays unanswered
  // here because one test stages that answer deliberately.
  child.stdin.on('data', (b) => {
    for (const line of String(b).split('\n').filter(Boolean)) {
      let payload; try { payload = JSON.parse(line); } catch { continue; }
      const answer = (command, data) => child.stdout.write(JSON.stringify({type:'response',id:'qq',command,success:true,data})+'\n');
      if (payload.type === 'get_state') answer('get_state', {model:{provider:'ccproxy',id:'deepseek/deepseek-v4.1-flash'},sessionName:'归档',thinkingLevel:'medium',sessionFile:'/root/.pi/sessions/a.jsonl'});
      if (payload.type === 'get_available_models') answer('get_available_models', {models:[{provider:'ccproxy',id:'deepseek/deepseek-v4.1-flash'},{provider:'ccproxy',id:'deepseek/deepseek-v4.1-pro'}]});
      if (payload.type === 'set_model') answer('set_model', {provider:payload.provider,id:payload.modelId});
      // The builtin routes (/thinking, /name) ask the same child.
      if (payload.type === 'get_available_thinking_levels') answer('get_available_thinking_levels', {levels:['off','low','medium','high']});
      if (payload.type === 'set_thinking_level') answer('set_thinking_level', {});
      if (payload.type === 'set_session_name') answer('set_session_name', {});
    }
  });
  return child;
}
// What the bridge sent to a specific child process.
function newInputFor(proc) { return proc.written || ''; }
// The bridge sends through node:https, so the transport is faked at that module.
// Real PNG bytes: the bridge sniffs the type from the content, so a placeholder
// string would make every download test pass on an image that is not an image.
const PNG = Buffer.concat([
  Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),
  Buffer.alloc(64),
]);
// Above the shared confirm_over_mb threshold: confirmation tests use a large file.
const BIG = 11 * 1024 * 1024;
// Downloads go through the same https module, so the fake has to answer them with
// bytes. `oversizedImage` switches the response to a real 21MB body, because the
// cap is enforced on the downloaded file's size, not on the declared one.
let oversizedImage = false;
let videoFallback = false;
let failUpdateNotice = false;
let failActive = false;
let tokenCalls = 0, failToken = false;
const https = makeHttps((options, body) => {
  const path = options.path || '';
  if (path.includes('getAppAccessToken')) {
    tokenCalls++;
    return failToken ? {status:503,body:{}} : {body:{access_token:'fake',expires_in:3600}};
  }
  if (path === '/gateway') return {body:{url:'wss://fake'}};
  if (path.startsWith('/download')) return {body: oversizedImage ? Buffer.alloc(21 * 1024 * 1024) : PNG};
  const payload = JSON.parse(body);
  if (failUpdateNotice && payload.msg_id === 'upd-notice-fail') return {status: 500, body: {}};
  if (failActive && !payload.msg_id) return {status:403,body:{}};
  replies.push({...payload, destination:path});
  return {body:{}};
});
// qq.js resolves commands.json from its own directory, so the sandbox must
// mirror the real one instead of the test file's.
// /update shells out twice: once to shared/update.py and once to systemctl. Both are
// external commands, so both are the boundary -- replaced, and recorded, so a test can
// tell "updated and restarted" from "updated and forgot to restart".
const execCalls = [];
let updateVerdict = {ok:true, code:0, killed:false, seconds:12, summary:'Updated pi from 1.7.0 to 1.8.0'};
function execFile(file, args, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  execCalls.push({file, args});
  let stdout = '';
  if (String(args[0] || '').endsWith('update.py')) stdout = JSON.stringify(updateVerdict) + '\n';
  if (String(args[0] || '').endsWith('video.py')) {
    if (videoFallback) {
      stdout = JSON.stringify({ok:false, frames:[], reason:'probe_failed'});
    } else {
      const outdir = String(args[2] || '');
      const frames = [];
      for (const index of [1, 2]) {
        const target = path.join(outdir, `frame-0${index}.jpg`);
        fs.mkdirSync(outdir, {recursive:true});
        fs.writeFileSync(target, Buffer.concat([Buffer.from([0xff,0xd8,0xff,0xe0]), Buffer.alloc(32)]));
        frames.push(target);
      }
      stdout = JSON.stringify({ok:true, frames, duration:12.5, width:640, height:360, partial:false});
    }
  }
  callback(null, {stdout, stderr: ''});
}
// The bridge logs a refused UI request to stderr; capture it so a test can assert
// what an operator would actually see in the journal. It forwards to the real
// console.error, because a later block swaps that out to check log redaction.
const rejectedLogs = [];
const capturingConsole = {...console, error: (...args) => { rejectedLogs.push(args.map(String).join(' ')); console.error(...args); }};
const context = {__dirname: require('node:path').join(__dirname, '..', 'bridges'), require(name) { if(name==='fs') return fakeFs; if(name==='child_process') return {spawn,execFile}; if(name==='https') return https; if(name==='./qq-media') return qqMediaStub; if(name.startsWith('.')) return realRequire(require('node:path').resolve(context.__dirname, name)); return realRequire(name); }, console:capturingConsole, WebSocket:FakeWebSocket, AbortSignal, URL, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, process};
// The bridge resolves its config through lib/config.js, which reads the real
// environment. Point it at the fake platform record so the test never touches
// the host's credentials.
process.env.PI_BRIDGE_CONFIG = JSON.stringify(qqConfig);
vm.runInNewContext(fs.readFileSync(__dirname+'/../bridges/qq.js','utf8'),context,{filename:'qq.js'});
const tick = () => new Promise(r=>setTimeout(r,20));
(async()=>{
  await tick();
  const before = tokenCalls;
  failToken = true;
  const failed = await vm.runInNewContext('expires = 0; Promise.allSettled([getToken(), getToken()])', context);
  assert.ok(failed.every(r => r.status === 'rejected'));
  assert.equal(tokenCalls, before + 1);
  failToken = false;
  const tokens = await vm.runInNewContext('Promise.all([getToken(), getToken(), getToken()])', context);
  assert.ok(tokens.every(t => t === 'fake'));
  assert.equal(tokenCalls, before + 2);
  const send=(id,content,author='owner')=>socket.message({t:'C2C_MESSAGE_CREATE',d:{id,content,author:{user_openid:author}}});
  // Attachments from earlier blocks stay pending for five minutes, and a bare
  // "处理" with several waiting is ambiguous by design -- so each block that wants
  // one file to download starts by discarding the rest. Real users do not have
  // stale offers either; this keeps a failure here from being about leftovers.
  let clearN = 0;
  const clearPending = async () => { send('clear-' + (++clearN), 'n'); await new Promise(r=>setTimeout(r,80)); };
  // A failed start notice must not leave the bridge permanently busy.
  failUpdateNotice = true;
  send('upd-notice-fail', '/update keep'); await new Promise(r=>setTimeout(r,150));
  failUpdateNotice = false;
  execCalls.length = 0;
  send('upd-after-fail', '/update keep'); await new Promise(r=>setTimeout(r,150));
  assert.ok(execCalls.some(c=>String(c.args[0]||'').endsWith('update.py')), 'update must recover after start notice fails');

  // --- /update ----------------------------------------------------------
  // Two failures make this feature silently useless: updating a Pi the bridge does
  // not launch, and updating without restarting (the executable path is fixed at
  // start, so the new files sit unused). The update itself is `pi update` via
  // shared/update.py, so the assertions are about the calls, not the wording.
  execCalls.length = 0;
  send('upd-keep','/update keep'); await new Promise(r=>setTimeout(r,150));
  assert.ok(execCalls.some(c=>String(c.args[0]||'').endsWith('update.py')),
    '/update runs the shared update command: ' + JSON.stringify(execCalls));
  assert.ok(replies.some(r=>r.msg_id==='upd-keep' && r.content.includes('原始输出不通过聊天传送') && !r.content.includes('Updated pi')),
    'the update result reaches the user: ' + JSON.stringify(replies.filter(r=>r.msg_id==='upd-keep')));
  assert.ok(replies.some(r=>r.msg_id==='upd-keep' && r.content.includes('跳过重启')),
    '/update keep says the new version needs a restart to take effect');
  assert.deepStrictEqual(execCalls.filter(c=>c.file==='/usr/bin/systemctl'), [],
    '/update keep must not restart the service');
  assert.ok(!child, '/update never starts Pi: it is the bridge\'s own command');

  execCalls.length = 0;
  send('upd-go','/update'); await new Promise(r=>setTimeout(r,150));
  const restarts = execCalls.filter(c=>c.file==='/usr/bin/systemctl');
  assert.ok(restarts.length===1 && restarts[0].args.includes('restart') && restarts[0].args.includes('pi-qq.service'),
    'a successful update restarts this service: ' + JSON.stringify(execCalls));
  assert.ok(replies.some(r=>r.msg_id==='upd-go' && r.content.includes('正在重启服务')),
    'the restart is announced before it happens');

  // A failed update installs nothing, so nothing is stale: restarting would only
  // drop a session for no gain.
  updateVerdict = {ok:false, code:1, killed:false, seconds:3, summary:'Error: EACCES'};
  execCalls.length = 0;
  send('upd-fail','/update'); await new Promise(r=>setTimeout(r,150));
  assert.ok(replies.some(r=>r.msg_id==='upd-fail' && r.content.includes('更新失败')),
    'a failed update is reported: ' + JSON.stringify(replies.filter(r=>r.msg_id==='upd-fail')));
  assert.ok(replies.some(r=>r.msg_id==='upd-fail' && r.content.includes('更新失败') && !r.content.includes('EACCES')),
    'the failure carries its reason');
  assert.deepStrictEqual(execCalls.filter(c=>c.file==='/usr/bin/systemctl'), [],
    'a failed update must not restart');
  // A stalled registry and a broken install need different next steps.
  updateVerdict = {ok:false, code:null, killed:true, seconds:1200, summary:'still working'};
  send('upd-slow','/update'); await new Promise(r=>setTimeout(r,150));
  assert.ok(replies.some(r=>r.msg_id==='upd-slow' && r.content.includes('更新超时')),
    'a killed run is a timeout, not a failure: ' + JSON.stringify(replies.filter(r=>r.msg_id==='upd-slow')));
  updateVerdict = {ok:true, code:0, killed:false, seconds:2, summary:'pi is already up to date'};



  send('first','first task'); await tick(); assert.ok(child, 'first task starts Pi');
  send('second','second task'); await tick();
  assert.ok(replies.some(r=>r.msg_id==='second' && r.content===REPLIES.queued));
  assert.doesNotMatch(child.written,/second task/);
  const beforeSchedule = newInputFor(child);
  send('busy-natural-schedule', '2分钟后提醒我喝水'); await tick();
  assert.ok(replies.some(r=>r.msg_id==='busy-natural-schedule' && r.content === REPLIES.busy), 'a reminder during a task is refused as busy');
  assert.equal(newInputFor(child), beforeSchedule, 'busy reminder does not interrupt the active task');
  send('busy-command-schedule', '/schedule once 2m 测试'); await tick();
  assert.ok(replies.some(r=>r.msg_id==='busy-command-schedule' && r.content === REPLIES.busy), 'a schedule command during a task is refused as busy');
  assert.equal(newInputFor(child), beforeSchedule, 'busy command does not interrupt the active task');
  let input=''; child.stdin.on('data', b=>{ input += b; });
  // A prompt QQ cannot render (free text, a select) is cancelled and the user is told,
  // instead of a task that silently loses a step. Sent while the turn is still open:
  // a request that arrives after the turn settled belongs to no one.
  child.stdout.write(JSON.stringify({type:'extension_ui_request',method:'input',id:'ui-input',title:'type something'})+String.fromCharCode(10));
  await tick();
  // Refusing a request silently leaves an operator with "a request was skipped"
  // and no way to find which extension asked. The method and title go to stderr;
  // no input payload, because a prompt can carry file paths and command lines.
  assert.ok(rejectedLogs.some(line=>line.includes('input') && line.includes('type something')),
    'a refused request names its method and title: ' + JSON.stringify(rejectedLogs));
  assert.ok(!rejectedLogs.some(line=>line.includes('SECRET')), 'a refused request does not log its body');
  // A one-way notification asks no question, so refusing it and telling the user
  // "a request was skipped" is noise about something that never happened. These
  // four are fire-and-forget in Pi's RPC mode: no response is expected.
  const shownBefore = replies.filter(r=>r.content.includes(REPLIES.request_not_shown)).length;
  for (const method of ['setWidget','setStatus','setTitle','set_editor_text']) {
    child.stdout.write(JSON.stringify({type:'extension_ui_request',method,id:'ui-'+method,widgetKey:'web-activity',widgetLines:['searching']})+String.fromCharCode(10));
  }
  await tick();
  assert.equal(replies.filter(r=>r.content.includes(REPLIES.request_not_shown)).length, shownBefore,
    'a one-way notification is not reported to the user: ' + JSON.stringify(replies.filter(r=>r.content.includes(REPLIES.request_not_shown))));
  assert.ok(!child.written.includes('ui-setWidget'), 'a one-way notification gets no reply');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10)); await tick();
  // Same sentences as the Telegram bridge: the shared file is the one home for them.
  assert.ok(replies.some(r=>r.content.includes(REPLIES.request_not_shown)),
    'a request QQ cannot show is reported');
  assert.match(input,/second task/);
  child.stdout.write(JSON.stringify({type:'agent_settled'})+'\n'); await tick();
  send('third','third task'); await tick(); assert.match(input,/third task/, 'new task accepted after completion');
  // Let the third task finish; only then is the channel idle. The busy flag clears
  // in a promise callback, so it is waited on rather than assumed after one tick.
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10));
  for (let i=0; i<40; i++) await tick();
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'busy-attachment',content:'',attachments:[{url:'https://example.invalid/download/a.png',size:BIG,content_type:'image'}],author:{user_openid:'owner'}}});
  await tick();
  assert.ok(replies.some(r=>r.msg_id==='busy-attachment'), 'attachment offer recorded');
  send('busy-attachment-task', '另一个任务'); await tick();
  send('busy-attachment-confirm', 'y'); await tick();
  assert.ok(replies.some(r=>r.msg_id==='busy-attachment-confirm' && r.content === REPLIES.busy), 'busy attachment confirmation is refused');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+'\n'); await new Promise(r=>setTimeout(r,80));
  const beforeRetry = newInputFor(child).length;
  send('busy-attachment-retry', 'y'); await new Promise(r=>setTimeout(r,250));
  assert.ok(newInputFor(child).slice(beforeRetry).includes('images'), 'the attachment is still available after a busy refusal');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+'\n'); await new Promise(r=>setTimeout(r,80));
  // The channel is idle now: /reload replaces the child, the service keeps running.
  const beforeReload = child;
  send('reload','/reload'); await tick(); await new Promise(r=>setTimeout(r,100));
  assert.ok(replies.some(r=>r.msg_id==='reload' && r.content.includes('会话已重新加载')), '/reload is answered: ' + JSON.stringify(replies.filter(r=>r.msg_id==='reload')));
  assert.notStrictEqual(child, beforeReload, '/reload starts a new child');
  assert.ok(beforeReload.exitCode !== null, '/reload stops the old child');
  assert.ok(!replies.some(r=>r.msg_id==='reload' && r.content === UNKNOWN), '/reload is not reported as unknown');
  // /new switches the running child's session over RPC. Replacing the child instead
  // would resume the session it was started with, which is the old conversation.
  const beforeNew = child, newOffset = newInputFor(child).length;
  send('new','/new'); await tick();
  assert.match(newInputFor(child).slice(newOffset), /"type":"new_session"/, '/new asks the child for a new session: ' + newInputFor(child).slice(newOffset));
  assert.ok(!replies.some(r=>r.msg_id==='new'), '/new does not answer before the child confirms');
  child.stdout.write(JSON.stringify({type:'response',id:'qq',command:'new_session',success:true,data:{cancelled:false}})+String.fromCharCode(10));
  await new Promise(r=>setTimeout(r,80));
  assert.ok(replies.some(r=>r.msg_id==='new' && r.content === REPLIES.new_session), '/new reports the switch: ' + JSON.stringify(replies.filter(r=>r.msg_id==='new')));
  assert.strictEqual(child, beforeNew, '/new keeps the child that is already running');
  // /model is answered from the child's own model list: Pi's /model is an
  // interactive selector, so the bridge asks for the list and the switch over RPC.
  const beforeModel = newInputFor(child).length;
  send('model-list','/model'); await new Promise(r=>setTimeout(r,120));
  const modelList = (replies.find(r=>r.msg_id==='model-list') || {}).content || '';
  assert.ok(modelList.includes('可用模型'), '/model lists what Pi reports: ' + modelList);
  assert.ok(modelList.includes('2. ccproxy/deepseek/deepseek-v4.1-pro'), 'every index is listed: ' + modelList);
  assert.match(newInputFor(child).slice(beforeModel), /"type":"get_available_models"/, 'the list is asked for, not cached');
  const beforeSwitch = newInputFor(child).length;
  send('model-switch','/model 2'); await new Promise(r=>setTimeout(r,120));
  assert.ok(replies.some(r=>r.msg_id==='model-switch' && r.content === '已切换到 ccproxy/deepseek/deepseek-v4.1-pro。'), 'the switch is confirmed: ' + JSON.stringify(replies.filter(r=>r.msg_id==='model-switch')));
  assert.match(newInputFor(child).slice(beforeSwitch), /"type":"set_model"/, 'the switch is asked for over RPC');
  assert.ok(!replies.some(r=>r.msg_id==='model-list' && r.content === UNKNOWN), '/model is not reported as unknown');

  // --- Pi's builtin commands are routed, never handed to the model -----------
  const beforeBuiltin = newInputFor(child).length;
  send('thinking','/thinking high'); await new Promise(r=>setTimeout(r,150));
  assert.ok(replies.some(r=>r.msg_id==='thinking' && r.content === '思考等级已设为 high。'), 'a level is set through the child: ' + JSON.stringify(replies.filter(r=>r.msg_id==='thinking')));
  assert.match(newInputFor(child).slice(beforeBuiltin), /"type":"set_thinking_level"/, 'the level is set over RPC');
  assert.ok(!replies.some(r=>r.msg_id==='thinking' && r.content === UNKNOWN), '/thinking is not reported as unknown');
  send('name','/name 归档二'); await new Promise(r=>setTimeout(r,150));
  assert.ok(replies.some(r=>r.msg_id==='name' && r.content === '会话名称已设为 归档二。'), 'the name is set through the child: ' + JSON.stringify(replies.filter(r=>r.msg_id==='name')));
  // Not routed on purpose: the reply says where the command does work instead of
  // silently handing the text to the model.
  const beforeUnrouted = newInputFor(child).length;
  for (const text of ['/compact 只看结论', '/session', '/clone', '/export']) {
    const id = 'unrouted' + text.replace(/[^a-z]/g, '');
    send(id, text); await new Promise(r=>setTimeout(r,120));
    assert.ok(replies.some(r=>r.msg_id===id && r.content === REPLIES.builtin_terminal_only.replace('{command}', text.split(' ')[0])),
      text + ' says it is terminal-only: ' + JSON.stringify(replies.filter(r=>r.msg_id===id)));
    assert.ok(!replies.some(r=>r.msg_id===id && r.content === UNKNOWN), text + ' is not reported as unknown');
  }
  assert.strictEqual(newInputFor(child).slice(beforeUnrouted), '', 'none of them reaches the child');
  const beforeQuit = newInputFor(child).length;
  send('quit','/quit'); await new Promise(r=>setTimeout(r,120));
  assert.ok(replies.some(r=>r.msg_id==='quit' && r.content === REPLIES.builtin_terminal_only.replace('{command}','/quit')), 'a host-only command says so: ' + JSON.stringify(replies.filter(r=>r.msg_id==='quit')));
  assert.strictEqual(newInputFor(child).slice(beforeQuit), '', 'a host-only command never reaches the child');
  send('modelling','/modelling'); await new Promise(r=>setTimeout(r,120));
  assert.ok(replies.some(r=>r.msg_id==='modelling' && r.content === UNKNOWN), 'a longer word is not a builtin command');
  let reloadInput=''; child.stdin.on('data', b=>{ reloadInput += b; });
  send('afterreload','after reload'); await tick();
  assert.match(reloadInput, /after reload/, 'the message after /reload reaches the new child');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10));
  for (let i=0; i<40; i++) await tick();
  send('failme','fail me'); await tick();
  const failedChild = child;
  failedChild.stdout.write(JSON.stringify({type:'response',id:'qq',success:false,error:'content is not iterable'})+String.fromCharCode(10));
  await tick();
  assert.ok(replies.some(r=>r.msg_id==='failme' && r.content===REPLIES.turn_failed), 'the failure reaches the user: ' + JSON.stringify(replies.filter(r=>r.msg_id==='failme')));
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
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'media3',content:'',attachments:[{url:'https://example.invalid/v.mp4',size:BIG,content_type:'video',filename:'v.mp4'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  const prompt = replies.find(r=>r.msg_id==='media3');
  assert.ok(prompt && /回复 y 同意下载并分析/.test(prompt.content), 'media asks for confirmation instead of downloading');
  assert.ok(prompt && /n 否不保存/.test(prompt.content), 'the decline must be one word too: ' + prompt.content);
  assert.ok(!/"message":"已收到文件/.test(input), 'media is not downloaded before confirmation');
  // QQ reports media as a MIME type (image/jpeg, video/mp4) and plain tags for the
  // rest, so a bare equality check would label every photo and video as a file.
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'mime-img',content:'',attachments:[{url:'https://example.invalid/p.jpg',size:BIG,content_type:'image/jpeg'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  const imgPrompt = replies.find(r=>r.msg_id==='mime-img');
  assert.ok(imgPrompt && imgPrompt.content.includes('收到图片'), 'image/jpeg is labelled an image: ' + (imgPrompt && imgPrompt.content));
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'mime-vid',content:'',attachments:[{url:'https://example.invalid/v.mp4',size:BIG,content_type:'video/mp4'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  const vidPrompt = replies.find(r=>r.msg_id==='mime-vid');
  assert.ok(vidPrompt && vidPrompt.content.includes('收到视频'), 'video/mp4 is labelled a video: ' + (vidPrompt && vidPrompt.content));
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'tag-voice',content:'',attachments:[{url:'https://example.invalid/a.silk',size:BIG,content_type:'voice'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  const voicePrompt = replies.find(r=>r.msg_id==='tag-voice');
  assert.ok(voicePrompt && voicePrompt.content.includes('收到语音'), 'voice tag is labelled voice: ' + (voicePrompt && voicePrompt.content));
  // --- small attachments skip the confirmation prompt --------------------
  await clearPending();
  const beforeAuto = newInputFor(child).length;
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'auto-small',content:'',attachments:[{url:'https://example.invalid/download/a.png',size:PNG.length,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,250));
  assert.ok(!replies.some(r=>r.msg_id==='auto-small' && /回复 y/.test(r.content)),
    'small attachment is not offered for confirmation');
  const autoPayload = JSON.parse(newInputFor(child).slice(beforeAuto).trim().split('\n').filter(Boolean).pop() || '{}');
  assert.ok(Array.isArray(autoPayload.images) && autoPayload.images.length === 1,
    'small attachment is downloaded and sent without asking: ' + newInputFor(child).slice(beforeAuto).slice(0,200));
  child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'收到。'}]}})+String.fromCharCode(10));
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10));
  await new Promise(r=>setTimeout(r,100));
  // --- an image must reach the model as an image -------------------------
  // The wiring test only ever asserted that the source contains the right lines.
  // This drives the real handler: confirmation, download, encoding, RPC payload.
  await clearPending();
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'img-take',content:'这是什么',attachments:[{url:'https://example.invalid/download/a.png',size:BIG,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  const ask = replies.find(r=>r.msg_id==='img-take');
  // The prompt must not print the code: copying eight hex digits is friction with
  // no safety value, and a bare "处理" is the whole vocabulary.
  assert.ok(ask && !/[0-9a-f]{8}/.test(ask.content),
    'the prompt must not print a code: ' + (ask && ask.content));
  const beforeImage = newInputFor(child).length;
  const beforeCount = replies.length;
  send('img-go','y'); await new Promise(r=>setTimeout(r,250));
  const imagePayload = newInputFor(child).slice(beforeImage);
  const sentImage = JSON.parse(imagePayload.trim().split('\n').filter(Boolean).pop() || '{}');
  assert.strictEqual(sentImage.type, 'prompt', 'the image is sent as a prompt: ' + imagePayload);
  assert.ok(Array.isArray(sentImage.images) && sentImage.images.length === 1,
    'the downloaded image reaches Pi as an images block: ' + imagePayload.slice(0, 200));
  assert.strictEqual(sentImage.images[0].type, 'image');
  assert.strictEqual(sentImage.images[0].mimeType, 'image/png',
    'the MIME type comes from the bytes, not the QQ tag');
  assert.strictEqual(Buffer.from(sentImage.images[0].data, 'base64').subarray(0, 4).toString('latin1'), '\x89PNG');
  assert.ok(/收到图片/.test(sentImage.message), 'the prompt is the shared image wording');

  // --- the disk check looks at the downloads filesystem ------------------
  // It used to statfs("/") twice: the wrong filesystem when uploads live on their
  // own mount, and two syscalls for one answer.
  const downloadsDir = path.join(uploadsRoot, 'qq');
  // 上一轮的图片还在回答中；先把它收尾，否则「处理」会被当成忙时消息拒掉。
  child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'这是一只猫。'}]}})+String.fromCharCode(10));
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10));
  await new Promise(r=>setTimeout(r,80));
  await clearPending();
  statfsCalls.length = 0;
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'space-1',content:'',attachments:[{url:'https://example.invalid/download/a.png',size:BIG,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  send('space-1-go','y'); await new Promise(r=>setTimeout(r,250));
  assert.equal(statfsCalls.length, 1, '一次上传只查一次剩余空间: ' + JSON.stringify(statfsCalls));
  assert.ok(statfsCalls[0].startsWith(uploadsRoot), '查的是下载落地的那块盘，不是根分区: ' + statfsCalls[0]);
  assert.ok(fs.existsSync(statfsCalls[0]), '查的目录必须存在，否则拿不到文件系统: ' + statfsCalls[0]);
  // 下载目录先建好时就直接查它，而不是往上找。
  fs.mkdirSync(downloadsDir, {recursive: true});
  statfsCalls.length = 0;
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10)); await new Promise(r=>setTimeout(r,80));
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'space-2',content:'',attachments:[{url:'https://example.invalid/download/a.png',size:BIG,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  send('space-2-go','y'); await new Promise(r=>setTimeout(r,250));
  assert.deepEqual(statfsCalls, [downloadsDir], '目录已存在时查的就是它自己');
  child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'收到。'}]}})+String.fromCharCode(10));
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10)); await new Promise(r=>setTimeout(r,80));

  // --- video frames reach the model like images ---------------------------
  // A video is sampled into a handful of JPEG frames; a vision model receives
  // them in the same images block as a photo. When tools are missing, the
  // path-only wording is used and nothing is attached.
  await clearPending();
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'vid-take',content:'看看这段',attachments:[{url:'https://example.invalid/download/clip.mp4',size:BIG,content_type:'video/mp4',filename:'clip.mp4'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  const vidAsk = replies.find(r=>r.msg_id==='vid-take');
  assert.ok(vidAsk && vidAsk.content.includes('收到视频'), 'video asks with the video wording: ' + (vidAsk && vidAsk.content));
  const beforeVideo = newInputFor(child).length;
  send('vid-go','y');
  await new Promise(r=>setTimeout(r,350));
  const sentVideo = JSON.parse(newInputFor(child).slice(beforeVideo).trim().split('\n').filter(Boolean).pop() || '{}');
  assert.strictEqual(sentVideo.type, 'prompt', 'video is sent as a prompt');
  assert.ok(Array.isArray(sentVideo.images) && sentVideo.images.length === 2,
    'video frames reach Pi as images: ' + JSON.stringify(sentVideo).slice(0, 200));
  assert.strictEqual(sentVideo.images[0].mimeType, 'image/jpeg', 'frames are JPEG');
  assert.strictEqual(Buffer.from(sentVideo.images[0].data, 'base64').subarray(0, 3).toString('hex'), 'ffd8ff');
  assert.ok(/抽取 2 帧/.test(sentVideo.message), 'prompt names the frame count: ' + sentVideo.message);
  assert.ok(/12.5 秒/.test(sentVideo.message) && /640x360/.test(sentVideo.message), 'prompt includes video metadata');
  assert.ok(/\[能力\]/.test(sentVideo.message), 'prompt defers capability to the session line');
  const videoDirs = fs.readdirSync(downloadsDir, {withFileTypes:true}).filter(e=>e.name.startsWith('.video-'));
  assert.equal(videoDirs.length, 0, 'temporary frame directory is removed after sending');
  child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'看到了。'}]}})+'\n');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10));
  await new Promise(r=>setTimeout(r,100));
  await clearPending();
  videoFallback = true;
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'vid-fallback',content:'',attachments:[{url:'https://example.invalid/download/bad.mp4',size:BIG,content_type:'video/mp4'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  send('vid-fallback-go','y');
  await new Promise(r=>setTimeout(r,300));
  const fallbackPayload = JSON.parse(newInputFor(child).trim().split('\n').filter(Boolean).pop() || '{}');
  videoFallback = false;
  assert.ok(!Array.isArray(fallbackPayload.images) || fallbackPayload.images.length === 0,
    'a failed extraction sends no images');
  assert.ok(/无法查看视频画面/.test(fallbackPayload.message || ''), 'fallback says frames are unavailable');
  child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'看不到。'}]}})+'\n');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10));
  await new Promise(r=>setTimeout(r,100));

  // --- the instruction after the code reaches the model -------------------
  // "处理 e9f7265a，提取出兑换码" used to match nothing: the branch required the
  // whole message to be "处理 <code>", so it fell through as an ordinary task with
  // no image, and the model searched the disk for a file named after the code.
  // The previous image is still being answered and a busy channel refuses new work.
  // Settle that turn the way the real RPC does instead of racing a fixed delay.
  child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'这是一只猫。'}]}})+'\n');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
  await new Promise(r=>setTimeout(r,80));
  await clearPending();
  const originalLstat = fakeFs.lstatSync;
  fakeFs.lstatSync = (name,...args) => path.dirname(name)===downloadsDir ? {size:10*1024**3} : originalLstat(name,...args);
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'quota',content:'',attachments:[{url:'https://example.invalid/download/a.png',size:BIG,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  send('quota-go','y'); await new Promise(r=>setTimeout(r,250));
  fakeFs.lstatSync = originalLstat;
  assert.ok(replies.some(r=>r.msg_id==='quota-go' && r.content.includes('磁盘空间不够')));
  await clearPending();
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'img-with-ask',content:'',attachments:[{url:'https://example.invalid/download/a.png',size:BIG,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  const ask2 = replies.find(r=>r.msg_id==='img-with-ask');
  assert.ok(ask2 && !/[0-9a-f]{8}/.test(ask2.content), 'no code is printed: ' + (ask2 && ask2.content));
  const before2 = newInputFor(child).length;
  send('img-with-ask-go','y，提取出兑换码');
  await new Promise(r=>setTimeout(r,250));
  const payload2 = JSON.parse(newInputFor(child).slice(before2).trim().split('\n').filter(Boolean).pop() || '{}');
  assert.ok(/提取出兑换码/.test(payload2.message || ''),
    'the instruction after the code must reach the model: ' + (payload2.message || '').slice(0, 200));
  assert.ok(/我的要求：提取出兑换码/.test(payload2.message || ''),
    'the instruction must be labelled apart from a caption: ' + (payload2.message || '').slice(0, 300));
  assert.ok(Array.isArray(payload2.images) && payload2.images.length === 1,
    'the image is still sent alongside the instruction');

  // --- several waiting files are numbered, not guessed --------------------
  // Two offers waiting means "处理" cannot name one. Guessing would download the
  // wrong file, so the reply lists them by arrival order and asks for a number --
  // numbers can be counted, where the old prompt made the user copy eight hex
  // digits to say "this one".
  await clearPending();
  // An attachment is not accepted while a task runs, so each of the two is sent
  // and settled before the next arrives -- otherwise the second would be refused
  // with BUSY_TEXT and only one would be waiting.
  const settle = async () => {
    child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'好的。'}]}})+'\n');
    child.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
    await new Promise(r=>setTimeout(r,100));
  };
  await settle();
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'crowd-1',content:'',attachments:[{url:'https://example.invalid/download/a.png',size:BIG,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,120));
  await settle();
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'crowd-2',content:'',attachments:[{url:'https://example.invalid/download/b.mp4',size:BIG,content_type:'video/mp4'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,120));
  await settle();
  const before4 = newInputFor(child).length;
  send('nocode-many','y 提取兑换码');
  await new Promise(r=>setTimeout(r,120));
  assert.strictEqual(newInputFor(child).slice(before4), '', 'an ambiguous code must not reach the model');
  const manyReply = replies.find(r=>r.msg_id==='nocode-many');
  assert.ok(manyReply && /个文件等着处理/.test(manyReply.content),
    'an ambiguous 处理 must ask which one: ' + (manyReply && manyReply.content));
  assert.ok(manyReply && /1\. 图片/.test(manyReply.content) && /2\. 视频/.test(manyReply.content),
    'the list is numbered in arrival order and named: ' + (manyReply && manyReply.content));
  assert.ok(manyReply && !/[0-9a-f]{8}/.test(manyReply.content),
    'the answer must not be a hex code: ' + (manyReply && manyReply.content));
  // Answering with the number downloads that file.
  const beforeNum = newInputFor(child).length;
  send('nocode-pick','y 2');
  await new Promise(r=>setTimeout(r,250));
  assert.ok(/"type":"prompt"/.test(newInputFor(child).slice(beforeNum)),
    '处理 2 must download the second one');

  // --- "处理" and "否" alone are the whole vocabulary ---------------------
  // Asking someone to copy eight hex digits to accept a download they just started
  // is friction with no safety value: the code identifies a file, it is not a
  // confirmation gesture.
  //
  // Earlier blocks left several attachments pending, so they are declined first:
  // with more than one waiting, a bare 处理 is ambiguous by design and the check
  // below would be measuring that instead.
  // One "否" clears every offer, so one is enough.
  await clearPending();

  child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'好的。'}]}})+'\n');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
  await new Promise(r=>setTimeout(r,100));
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'bare-go',content:'',attachments:[{url:'https://example.invalid/download/a.png',size:BIG,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,100));
  const bareAsk = replies.find(r=>r.msg_id==='bare-go');
  assert.ok(bareAsk && /回复 y 同意下载并分析/.test(bareAsk.content), 'the prompt offers one word: ' + (bareAsk && bareAsk.content));
  const beforeBare = newInputFor(child).length;
  send('bare-go-yes','y');
  await new Promise(r=>setTimeout(r,250));
  const barePayload = newInputFor(child).slice(beforeBare);
  assert.ok(/"type":"prompt"/.test(barePayload), 'a bare 处理 downloads and asks: ' + barePayload.slice(0, 120));
  const bareSent = JSON.parse(barePayload.trim().split('\n').filter(Boolean).pop() || '{}');
  assert.ok(Array.isArray(bareSent.images) && bareSent.images.length === 1,
    'a bare 处理 must still send the image');

  child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'好的。'}]}})+'\n');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
  await new Promise(r=>setTimeout(r,100));
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'bare-no',content:'',attachments:[{url:'https://example.invalid/download/a.png',size:BIG,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,100));
  const beforeNo = newInputFor(child).length;
  send('bare-no-go','n');
  await new Promise(r=>setTimeout(r,150));
  const noReply = replies.find(r=>r.msg_id==='bare-no-go');
  assert.ok(noReply && /已忽略/.test(noReply.content),
    '否 must decline the download: ' + (noReply && noReply.content));
  assert.strictEqual(newInputFor(child).slice(beforeNo), '', 'declining downloads nothing');

  // --- an image above the solver cap is refused, not encoded ------------
  // 20MB is what a provider accepts for one inline image. A 5GB photo would be
  // base64-encoded into a single request (~6.7GB of string) and take the service
  // down, so the cap has to be enforced before reading the file.
  oversizedImage = true;
  // The previous image is still being answered and a busy channel refuses new work.
  // Let the model finish that turn the way the real RPC does, so the channel is
  // free again instead of racing a fixed delay.
  child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'这是一只猫。'}]}})+'\n');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
  await new Promise(r=>setTimeout(r,80));
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'img-huge',content:'',attachments:[{url:'https://example.invalid/download/huge.png',size:21*1024*1024,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,120));
  const hugeAsk = replies.find(r=>r.msg_id==='img-huge');
  assert.ok(hugeAsk && /回复 y 同意下载并分析/.test(hugeAsk.content),
    'the oversized image still asks first: ' + (hugeAsk && hugeAsk.content));
  const beforeHuge = newInputFor(child).length;
  send('img-huge-go','y');
  // Wait for the refusal rather than a fixed delay: the reply is async and a slow
  // host would otherwise assert on a reply that has not been sent yet.
  const refusedBy = Date.now() + 3000;
  while (Date.now() < refusedBy && !replies.some(r=>r.msg_id==='img-huge-go')) await new Promise(r=>setTimeout(r,20));
  const hugeInput = newInputFor(child).slice(beforeHuge);
  assert.ok(!/"images"/.test(hugeInput), 'an oversized image is never base64-encoded into the request');
  assert.ok(replies.some(r=>r.msg_id==='img-huge-go' && r.content === '图片超过 20MB，请压缩后重发。'),
    'the refusal names the limit: ' + JSON.stringify(replies.filter(r=>r.msg_id==='img-huge-go')));
  oversizedImage = false;

  // The refusal is sent before the media handler's finally clears busy. Wait for
  // that handler to finish, then prove the reminder actually reaches Pi.
  await new Promise(r=>setTimeout(r,100));
  const beforeReminder = newInputFor(child).length;
  send('remind','1分钟后叫我喝水');
  const reminderDeadline = Date.now() + 3000;
  while (Date.now() < reminderDeadline && !newInputFor(child).slice(beforeReminder).includes('/schedule')) await new Promise(r=>setTimeout(r,20));
  assert.ok(newInputFor(child).slice(beforeReminder).includes('/schedule'), 'reminder reaches Pi');
  send('sched','/schedule once 2m 测试'); await tick();
  // The reminder is still running; /reload must not discard its turn.
  const busyChild = child;
  send('busyreload','/reload'); await tick();
  assert.strictEqual(child, busyChild, '/reload must not replace a busy child');
  assert.strictEqual(busyChild.exitCode, null, 'the working child is not stopped');
  assert.ok(replies.some(r=>r.msg_id==='busyreload' && r.content===REPLIES.busy), '/reload reports busy: ' + JSON.stringify(replies.filter(r=>r.msg_id==='busyreload')));
  assert.ok(!replies.some(r=>r.msg_id==='sched' && r.content === UNKNOWN), '/schedule is a known command');
  send('help','/help'); await tick();
  assert.ok(replies.some(r=>r.msg_id==='help' && r.content.includes('/model')), 'help lists commands');
  const helpLines = ((replies.find(r=>r.msg_id==='help') || {}).content || '').split('\n').map(line=>line.split(' ')[0]);
  assert.ok(helpLines.includes('/thinking'), 'help lists the builtin commands chat can run');
  for (const name of ['/compact', '/session', '/clone', '/export']) {
    assert.ok(!helpLines.includes(name), name + ' stays in the terminal, so it is not advertised');
  }
  // Built-ins must be answered before the unknown-command check, or /help would be
  // reported as 无此命令 on one platform only. Ordering is observed through the answer
  // itself, not through where the checks sit in the source: a source position says
  // nothing about which branch a message actually lands in.
  assert.ok(!replies.some(r=>r.msg_id==='help' && r.content === UNKNOWN), '/help is never reported as unknown');
  send('pathlike','/var/log 是什么'); await tick();
  assert.ok(!replies.some(r=>r.msg_id==='pathlike' && r.content === UNKNOWN), 'paths are not treated as commands');
  send('unknown','/nosuchcommand'); await tick();
  assert.ok(replies.some(r=>r.msg_id==='unknown' && r.content === UNKNOWN), 'unknown command is answered locally');
  assert.ok(!/"nosuchcommand"/.test(input), 'unknown command is not sent to Pi');

  // Restarting mid-turn would drop the answer the user is waiting for: an update
  // followed by a restart kills the bridge that is holding the answer.
  execCalls.length = 0;
  send('upd-task','一个还没跑完的任务'); await tick();
  send('upd-busy','/update'); await new Promise(r=>setTimeout(r,120));
  assert.ok(replies.some(r=>r.msg_id==='upd-busy' && r.content===REPLIES.busy),
    '/update is refused while a task runs: ' + JSON.stringify(replies.filter(r=>r.msg_id==='upd-busy')));
  assert.deepStrictEqual(execCalls, [], 'a refused update runs nothing');

  // A long answer is split at 1500 characters and capped at four messages. The
  // truncation notice used to be appended *after* the split, which made the fourth
  // message 1511 characters -- past the limit the split exists to respect, so the
  // rejected message would have been the one saying the answer was cut.
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10));
  for (let i=0; i<20; i++) await tick();
  const longAnswer = '字'.repeat(7000);
  send('long-reply','讲个长故事'); await tick();
  child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:longAnswer}]}})+'\n');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10));
  for (let i=0; i<20; i++) await tick();
  const longChunks = replies.filter(r=>r.msg_id==='long-reply').map(r=>r.content);
  assert.equal(longChunks.length, 4, 'four messages at most: ' + longChunks.length);
  for (const chunk of longChunks) assert.ok([...chunk].length <= 1500, 'every message fits the platform limit: ' + [...chunk].length);
  assert.match(longChunks[3], /（内容过长，已截断）$/, 'the lost tail is announced inside the last message');
  const delivered = longChunks.slice(0,3).join('') + longChunks[3].replace(/\n（内容过长，已截断）$/, '');
  assert.ok(longAnswer.startsWith(delivered), 'the kept part is the beginning of the answer, in order');

  // --- a long turn sends no progress notices ------------------------------
  // The user asked to keep only queue notices and hear back when the answer is
  // ready; the task result is the only reply a long turn may spend.
  send('slow-task','跑个长任务'); await new Promise(r=>setTimeout(r,400));
  assert.deepEqual(replies.filter(r=>r.msg_id==='slow-task'), [],
    'no interim progress message while the turn runs');
  child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'长任务做完了'}]}})+'\n');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
  await new Promise(r=>setTimeout(r,150));
  assert.deepEqual(replies.filter(r=>r.msg_id==='slow-task').map(r=>r.content), ['长任务做完了'],
    'the answer is the only message sent for the turn');
  for (let i=0;i<20;i++) await tick();
  // --- an idle child is handed back instead of staying resident -----------
  // The child exists to answer a message. Between conversations it is only the Pi
  // runtime's memory sitting on a 967MB host that three bridges share, and a new
  // message brings a fresh one up in seconds.
  for (const _ of [1,2]) { child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10)); await new Promise(r=>setTimeout(r,120)); }
  const beforeIdle = newInputFor(child).length;
  send('idle-turn','空闲前的最后一条');
  const idleDeadline = Date.now() + 3000;
  while (Date.now() < idleDeadline && !newInputFor(child).slice(beforeIdle).includes('空闲前的最后一条')) await new Promise(r=>setTimeout(r,20));
  assert.ok(child && child.exitCode === null, '这一轮真的跑完了，子进程是活的');
  assert.ok(newInputFor(child).slice(beforeIdle).includes('空闲前的最后一条'), '任务送到子进程');
  process.env.PI_CHILD_IDLE_MS = '100';
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10));
  await new Promise(r=>setTimeout(r,300));
  assert.ok(child.exitCode !== null, '空闲后子进程被结束，不再常驻');
  const idleChild = child;
  send('idle-next','又一条消息'); await new Promise(r=>setTimeout(r,120));
  assert.notStrictEqual(child, idleChild, '下一条消息重新拉起子进程');
  assert.ok(/"message":"又一条消息"/.test(newInputFor(child)), '新消息送到新子进程: ' + newInputFor(child).slice(-200));
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10));
  delete process.env.PI_CHILD_IDLE_MS;
  await new Promise(r=>setTimeout(r,60));

  // --- send_file is intercepted, uploaded and sent as QQ rich media -------
  const videoPath = path.join(uploadsRoot, 'outbound.mp4');
  fs.writeFileSync(videoPath, Buffer.from('fake mp4'));
  send('file-turn', '发一个视频'); await tick();
  const fileOffset = newInputFor(child).length;
  child.stdout.write(JSON.stringify({type: 'extension_ui_request', id: 'ui-file', method: 'confirm',
    title: 'pi-chat-bridge:send-file', message: JSON.stringify({path: videoPath, caption: '看视频'})}) + '\n');
  const fileDeadline = Date.now() + 3000;
  while (Date.now() < fileDeadline && !(newInputFor(child).slice(fileOffset).includes('"confirmed":true') &&
    replies.some(r => r.msg_id === 'file-turn' && r.msg_type === 7))) {
    await new Promise(r => setTimeout(r, 20));
  }
  const fileInput = newInputFor(child).slice(fileOffset);
  assert.match(fileInput, /"confirmed":true/, 'send_file confirmation is answered');
  assert.ok(!fileInput.includes(REPLIES.request_not_shown), 'send_file is not reported as an unshown UI request');
  assert.equal(qqUploadCalls.length, 1, 'local file goes through QQ chunked upload');
  assert.equal(qqUploadCalls[0].openid, 'owner');
  assert.equal(qqUploadCalls[0].filePath, videoPath);
  const fileReplies = replies.filter(r => r.msg_id === 'file-turn');
  assert.ok(fileReplies.some(r => r.msg_type === 0 && r.content === '看视频'), 'caption is sent before media');
  const mediaReply = fileReplies.find(r => r.msg_type === 7);
  assert.ok(mediaReply, 'a msg_type=7 media message is sent: ' + JSON.stringify(fileReplies));
  assert.deepEqual(mediaReply.media, {file_info: 'FILE_INFO_TEST'});
  assert.equal(mediaReply.destination, '/v2/users/owner/messages');
  assert.equal(mediaReply.msg_seq, 2, 'caption and media each spend one passive reply slot');
  child.stdout.write(JSON.stringify({type: 'agent_settled'}) + '\n');
  await new Promise(r => setTimeout(r, 100));

  child.kill(); console.log('QQ gateway busy regression passed');

  // A legacy list is not permission. Group identities are scoped to their group.
  {
    const siblings = [];
    const exec2 = [];
    const spawn2 = (command, args, options = {}) => {
      const proc = new EventEmitter();
      // The session directory a chat gets is decided by this variable, so the test
      // has to see the environment the bridge actually spawns with.
      proc.env = options.env || {}; proc.stdout = new PassThrough(); proc.stdin = new PassThrough(); proc.exitCode = null;
      proc.kill = () => { proc.exitCode = 0; proc.emit('exit'); };
      proc.written = '';
      proc.stdin.on('data', b => { proc.written += b; });
      siblings.push(proc);
      return proc;
    };
    let socket2;
    class Socket2 { static OPEN = 1; constructor() { socket2 = this; this.handlers = {}; this.readyState = 1; } addEventListener(n, f) { this.handlers[n] = f; } send() {} message(data) { this.handlers.message({data: JSON.stringify(data)}); } }
    const multiPath = path.join(uploadsRoot,'platforms.json');
    fs.writeFileSync(multiPath,JSON.stringify({qq:{...qqConfig.qq,user_ids:['guest'],groups:[{appid:'dummy',owner:'owner',group_openid:'team'}]}}));
    const context2 = {
      ...context, WebSocket: Socket2, process:{...process,env:{...process.env,PI_BRIDGE_CONFIG:''}},
      require(name) {
        if (name.endsWith('/lib/config.js')) return {config:{...realRequire(name).config,platformConfig:multiPath},readSettings:()=>JSON.parse(fs.readFileSync(multiPath))};
        if (name === 'child_process') return {spawn: spawn2, execFile: (file, args, options, callback) => { if (typeof options === 'function') callback = options; exec2.push({file, args}); callback(null, {stdout: '', stderr: ''}); }};
        if (name === 'https') return https;
        if (name === 'fs') return fakeFs;
        if (name.startsWith('.')) return realRequire(require('node:path').resolve(context.__dirname, name));
        return realRequire(name);
      },
    };
    const singleConfig = process.env.PI_BRIDGE_CONFIG;
    delete process.env.PI_BRIDGE_CONFIG;
    try {
      vm.runInNewContext(fs.readFileSync(__dirname+'/../bridges/qq.js','utf8'), context2, {filename:'qq-multi.js'});
    } finally {
      process.env.PI_BRIDGE_CONFIG = singleConfig;
    }
    // The gateway handshake is async: wait for the socket before sending.
    const readyDeadline = Date.now() + 3000;
    while (Date.now() < readyDeadline && !(socket2 && socket2.handlers.message)) await tick();
    assert.ok(socket2 && socket2.handlers.message, 'the second bridge connected: ' + rejectedLogs.slice(-3).join(' | '));
    const send2 = (id, content, author = 'owner') => socket2.message({t:'C2C_MESSAGE_CREATE', d:{id, content, author:{user_openid:author}}});
    const settle = proc => proc.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
    const group = (id,content,member_openid='admin',group_openid='team') => socket2.message({t:'GROUP_AT_MESSAGE_CREATE',d:{id,content,group_openid,author:{member_openid,user_openid:'owner'}}});
    const before=replies.length;
    send2('guest-msg','你好','guest'); send2('m-stranger','申请','stranger');
    send2('restart-guest','/restart','guest');
    group('bad-group','hi','admin','other'); group('bad-member','hi','');
    await tick();
    assert.equal(replies.length,before,'no grant prompts or replies to non-admins');
    assert.equal(siblings.length,0); assert.equal(exec2.length,0);
    const answer=id=>replies.find(r=>r.msg_id===id)?.content || '';
    const blocked=['/help','/start','/status','/new','/model abc','/restart','/update','/unbind team','/groupmodel team 2'];
    for(const cmd of blocked) group(cmd,cmd);
    await tick();
    for(const cmd of blocked) assert.match(answer(cmd),/私聊/);
    assert.equal(siblings.length,0); assert.equal(exec2.length,0);
    send2('m-owner','私聊'); group('group-ok',' 群问题 '); await tick();
    assert.equal(siblings.length,2);
    const [priv,team]=siblings;
    assert.equal(priv.env.PI_CHAT_USER,'owner'); assert.notEqual(team.env.PI_CHAT_USER,'owner');
    assert.equal(team.env.PI_QQ_GROUP,'1'); assert.equal(team.env.PI_REMINDER_BOT,undefined);
    assert.match(team.written,/群问题/); assert.doesNotMatch(priv.written,/群问题/);
    team.stdout.write(JSON.stringify({type:'extension_ui_request',id:'x',method:'confirm',title:'confirm',message:'PRIVATE'})+'\n');
    await tick(); assert.match(team.written,/"confirmed":false/);
    assert.ok(!replies.some(r=>String(r.content||'').includes('PRIVATE')));
    group('team-next','本成员后续'); await tick();
    assert.equal(answer('team-next'),REPLIES.queued);
    assert.doesNotMatch(team.written,/本成员后续/);
    settle(team); await tick();
    assert.match(team.written,/本成员后续/);
    assert.doesNotMatch(priv.written,/本成员后续/);
    settle(team); await tick();
    group('member','普通成员','other'); await tick();
    const member=siblings.at(-1);
    assert.notEqual(member.env.PI_CHAT_USER,team.env.PI_CHAT_USER);
    assert.equal(member.env.PI_QQ_GROUP,'1'); assert.match(member.written,/普通成员/);
    group('second','另一个成员','second'); await tick();
    group('third','超过上限','third'); await tick();
    assert.equal(siblings.length,4); assert.ok(replies.some(r=>r.msg_id==='third' && r.content===REPLIES.busy));
    settle(siblings.at(-1)); settle(member); await tick();
    assert.ok(replies.some(r=>r.msg_id==='member' && r.destination==='/v2/groups/team/messages'));
    group('again-ok','群问题'); await tick();
    group('group-busy','再问'); group('group-cmd','/restart'); await tick();
    assert.equal(exec2.length,0);
    assert.ok(replies.some(r=>r.msg_id==='group-busy' && r.content===REPLIES.queued));
    const resumed=siblings.at(-1);
    assert.equal(resumed.env.PI_CHAT_USER,team.env.PI_CHAT_USER);
    resumed.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'群答案'}]}})+'\n');
    settle(resumed); settle(priv); await tick();
    assert.match(resumed.written,/再问/);
    group('group-stop','/stop'); await tick();
    assert.ok(replies.some(r=>r.msg_id==='group-stop' && r.content===REPLIES.stopped));
    group('group-stop-cn','停止'); await tick();
    assert.ok(replies.some(r=>r.msg_id==='group-stop-cn' && [REPLIES.stopped,REPLIES.nothing_running].includes(r.content)));
    assert.ok(replies.some(r=>r.msg_id==='again-ok' && r.content==='群答案' && r.destination==='/v2/groups/team/messages'));
    assert.ok(replies.some(r=>r.msg_id==='m-owner' && r.destination==='/v2/users/owner/messages'));
    fs.writeFileSync(multiPath,JSON.stringify(qqConfig));
    group('revoked','撤销后'); await tick(); assert.doesNotMatch(resumed.written,/撤销后/); assert.equal(siblings.at(-1),resumed);
    const content=id=>replies.find(r=>r.msg_id===id)?.content || '';
    const settings=()=>JSON.parse(fs.readFileSync(multiPath));
    group('request','申请绑定','visitor','fresh'); await tick();
    const notices=()=>replies.filter(r=>!r.msg_id && r.destination==='/v2/users/owner/messages' && r.content.includes('fresh'));
    assert.equal(notices().length,1,'only the admin gets the binding request');
    const bind=notices()[0].content.match(/\/bind [a-f0-9]{12}/)[0];
    assert.match(content('request'),/申请/); assert.ok(!content('request').includes(bind));
    group('again','申请绑定','visitor','fresh'); send2('forged',bind,'guest'); await tick();
    assert.equal(notices().length,1); assert.deepEqual(settings(),qqConfig);
    send2('grant',bind); await tick(); assert.match(content('grant'),/已绑定/);
    assert.deepEqual(settings().qq.groups,[{appid:'dummy',owner:'owner',group_openid:'fresh'}]);
    group('live','立刻提问','member','fresh'); await tick();
    const fresh=siblings.at(-1); assert.match(fresh.written,/立刻提问/); settle(fresh); await tick();
    const select=async(id,arg)=>{
      send2(id,'/groupmodel fresh '+arg); await tick();
      const admin=siblings.find(s=>s.env.PI_CHAT_USER==='owner' && s.exitCode===null);
      assert.match(admin.written,/get_available_models/);
      admin.stdout.write(JSON.stringify({type:'response',id:'qq',success:true,data:{models:[{provider:'demo',id:'small'},{provider:'demo',id:'large'}]}})+String.fromCharCode(10));
      await tick(); assert.doesNotMatch(admin.written,/set_model/);
    };
    send2('fake-switch','/groupmodel fresh 2','guest'); await tick();
    assert.equal(settings().qq.groups[0].model,undefined);
    await select('available',''); assert.match(content('available'),/2. demo\/large/);
    await select('invalid','9'); assert.equal(settings().qq.groups[0].model,undefined);
    await select('choose','2'); assert.match(content('choose'),/demo\/large/);
    assert.deepEqual(settings().qq.groups[0].model,{provider:'demo',id:'large'});
    group('chosen','指定模型提问','member','fresh'); await tick();
    const chosen=siblings.at(-1);
    assert.equal(fresh.exitCode,0);
    assert.equal(chosen.env.PI_QQ_GROUP_MODEL,JSON.stringify({provider:'demo',id:'large'}));
    assert.equal(chosen.env.PI_CHAT_USER,fresh.env.PI_CHAT_USER);
    assert.match(chosen.written,/指定模型提问/);
    send2('default','/groupmodel fresh default'); await tick();
    assert.equal(settings().qq.groups[0].model,undefined); assert.equal(chosen.exitCode,null);
    settle(chosen); await tick();
    group('back','默认提问','member','fresh'); await tick();
    assert.equal(siblings.at(-1).env.PI_QQ_GROUP_MODEL,undefined);
    assert.match(siblings.at(-1).written,/默认提问/); settle(siblings.at(-1)); await tick();
    send2('list','/groups'); send2('remove','/unbind fresh'); await tick();
    assert.match(content('list'),/fresh/); assert.match(content('remove'),/已解除/);
    send2('replay',bind); group('disabled','不再处理','member','fresh'); await tick();
    assert.match(content('replay'),/失效/); assert.deepEqual(settings().qq.groups,[]);
    assert.doesNotMatch(fresh.written,/不再处理/);
    failActive=true; group('fallback','申请绑定','visitor','backup'); await tick(); failActive=false;
    send2('pending','/groups'); await tick(); assert.match(content('pending'),/backup.*\/bind /);
    console.log('QQ single admin and group isolation passed');
  }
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

  // A bare "Gateway closed" left an operator with no way to tell a server-side
  // rotation (1000/1012) from a dropped network (1006). The judgement lives in the
  // WebSocket close frame, so the log has to carry it.
  const closeLogs=[];
  const originalCloseError=console.error;
  console.error=(...args)=>closeLogs.push(args.map(String).join(' '));
  context.fetch=async()=>{ throw new Error('offline'); };
  socket.handlers.close({code:1006, reason:'', wasClean:false});
  socket.handlers.close({code:1012, reason:'service restart', wasClean:true});
  await new Promise(r=>setTimeout(r,20));
  console.error=originalCloseError;
  const closed=closeLogs.filter(l=>l.includes('Gateway closed'));
  assert.equal(closed.length, 2, 'each close is logged once');
  assert.ok(closed[0].includes('code=1006'), 'the abnormal close code is logged: ' + closed[0]);
  assert.ok(closed[1].includes('code=1012') && closed[1].includes('service restart'),
    'the reason the server gave is logged: ' + closed[1]);
  console.log('QQ gateway close diagnostics passed');
  process.exit(0);
})().catch(e=>{console.error(e); process.exitCode=1; if(child)child.kill();});
