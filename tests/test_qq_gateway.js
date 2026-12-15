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
const REPLIES = JSON.parse(fs.readFileSync(__dirname+'/../shared/replies.json','utf8'));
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
// Downloads write real files, so the uploads directory must be writable. It is a
// temp directory, never the host's state dir -- but not under os.tmpdir(): the
// bridge refuses a download when the free space is under 2GB, and /tmp is a 484MB
// tmpfs on this host, so every media test would be testing the refusal instead of
// the download. The home directory is on the same filesystem as the state dir.
const uploadsRoot = fs.mkdtempSync(require('node:os').homedir() + '/.qq-gateway-test-');
process.env.PI_BRIDGE_UPLOADS_DIR = uploadsRoot;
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
// Downloads go through the same https module, so the fake has to answer them with
// bytes. `oversizedImage` switches the response to a real 21MB body, because the
// cap is enforced on the downloaded file's size, not on the declared one.
let oversizedImage = false;
let failUpdateNotice = false;
let failActive = false;
const https = makeHttps((options, body) => {
  const path = options.path || '';
  if (path.includes('getAppAccessToken')) return {body:{access_token:'fake',expires_in:3600}};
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
  callback(null, {stdout, stderr: ''});
}
// The bridge logs a refused UI request to stderr; capture it so a test can assert
// what an operator would actually see in the journal. It forwards to the real
// console.error, because a later block swaps that out to check log redaction.
const rejectedLogs = [];
const capturingConsole = {...console, error: (...args) => { rejectedLogs.push(args.map(String).join(' ')); console.error(...args); }};
const context = {__dirname: require('node:path').join(__dirname, '..', 'bridges'), require(name) { if(name==='fs') return fakeFs; if(name==='child_process') return {spawn,execFile}; if(name==='https') return https; if(name.startsWith('.')) return realRequire(require('node:path').resolve(context.__dirname, name)); return realRequire(name); }, console:capturingConsole, WebSocket:FakeWebSocket, AbortSignal, URL, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, process};
// The bridge resolves its config through lib/config.js, which reads the real
// environment. Point it at the fake platform record so the test never touches
// the host's credentials.
process.env.PI_BRIDGE_CONFIG = JSON.stringify(qqConfig);
vm.runInNewContext(fs.readFileSync(__dirname+'/../bridges/qq.js','utf8'),context,{filename:'qq.js'});
const tick = () => new Promise(r=>setTimeout(r,20));
(async()=>{
  await tick();
  const send=(id,content,author='owner')=>socket.message({t:'C2C_MESSAGE_CREATE',d:{id,content,author:{user_openid:author}}});
  // Attachments from earlier blocks stay pending for five minutes, and a bare
  // "处理" with several waiting is ambiguous by design -- so each block that wants
  // one file to download starts by discarding the rest. Real users do not have
  // stale offers either; this keeps a failure here from being about leftovers.
  let clearN = 0;
  const clearPending = async () => { send('clear-' + (++clearN), '否'); await new Promise(r=>setTimeout(r,80)); };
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
  assert.ok(replies.some(r=>r.msg_id==='upd-keep' && r.content.includes('Updated pi from 1.7.0 to 1.8.0')),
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
  assert.ok(replies.some(r=>r.msg_id==='upd-fail' && r.content.includes('EACCES')),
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
  child.stdout.write(JSON.stringify({type:'extension_ui_request',method:'confirm',title:APPROVAL_TITLE+'\n破坏性、提权、服务或外发操作需要确认。',id:'ui1',message:'test operation'})+'\n');
  await tick(); assert.ok(replies.some(r=>r.msg_id==='first' && r.content.includes('回复“同意/是/y”')), 'approval displayed');
  send('second','second task'); await tick();
  assert.ok(replies.some(r=>r.msg_id==='second' && r.content.includes('上一个任务还没结束')), 'second task gets busy response');
  const beforeSchedule = newInputFor(child);
  send('busy-natural-schedule', '2分钟后提醒我喝水'); await tick();
  assert.ok(replies.some(r=>r.msg_id==='busy-natural-schedule' && r.content === REPLIES.busy), 'a reminder during a task is refused as busy');
  assert.equal(newInputFor(child), beforeSchedule, 'busy reminder does not interrupt the active task');
  send('busy-command-schedule', '/schedule once 2m 测试'); await tick();
  assert.ok(replies.some(r=>r.msg_id==='busy-command-schedule' && r.content === REPLIES.busy), 'a schedule command during a task is refused as busy');
  assert.equal(newInputFor(child), beforeSchedule, 'busy command does not interrupt the active task');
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
  assert.ok(replies.some(r=>r.content.includes(REPLIES.approval_too_long)),
    'undisplayable approval is reported: ' + JSON.stringify(replies.filter(r=>r.msg_id==='first')));
  assert.ok(replies.some(r=>r.content.includes(REPLIES.request_not_shown)),
    'a request QQ cannot show is reported');
  send('third','third task'); await tick(); assert.match(input,/third task/, 'new task accepted after completion');
  // Let the third task finish; only then is the channel idle. The busy flag clears
  // in a promise callback, so it is waited on rather than assumed after one tick.
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10));
  for (let i=0; i<40; i++) await tick();
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'busy-attachment',content:'',attachments:[{url:'https://example.invalid/download/a.png',size:PNG.length,content_type:'image'}],author:{user_openid:'owner'}}});
  await tick();
  assert.ok(replies.some(r=>r.msg_id==='busy-attachment'), 'attachment offer recorded');
  send('busy-attachment-task', '另一个任务'); await tick();
  send('busy-attachment-confirm', '处理'); await tick();
  assert.ok(replies.some(r=>r.msg_id==='busy-attachment-confirm' && r.content === REPLIES.busy), 'busy attachment confirmation is refused');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+'\n'); await new Promise(r=>setTimeout(r,80));
  const beforeRetry = newInputFor(child).length;
  send('busy-attachment-retry', '处理'); await new Promise(r=>setTimeout(r,250));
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
  assert.ok(prompt && /回复“处理”/.test(prompt.content), 'media asks for confirmation instead of downloading');
  assert.ok(prompt && /“否”不保存/.test(prompt.content), 'the decline must be one word too: ' + prompt.content);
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
  // --- an image must reach the model as an image -------------------------
  // The wiring test only ever asserted that the source contains the right lines.
  // This drives the real handler: confirmation, download, encoding, RPC payload.
  await clearPending();
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'img-take',content:'这是什么',attachments:[{url:'https://example.invalid/download/a.png',size:PNG.length,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  const ask = replies.find(r=>r.msg_id==='img-take');
  // The prompt must not print the code: copying eight hex digits is friction with
  // no safety value, and a bare "处理" is the whole vocabulary.
  assert.ok(ask && !/[0-9a-f]{8}/.test(ask.content),
    'the prompt must not print a code: ' + (ask && ask.content));
  const beforeImage = newInputFor(child).length;
  const beforeCount = replies.length;
  send('img-go','处理'); await new Promise(r=>setTimeout(r,250));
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
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'space-1',content:'',attachments:[{url:'https://example.invalid/download/a.png',size:PNG.length,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  send('space-1-go','处理'); await new Promise(r=>setTimeout(r,250));
  assert.equal(statfsCalls.length, 1, '一次上传只查一次剩余空间: ' + JSON.stringify(statfsCalls));
  assert.ok(statfsCalls[0].startsWith(uploadsRoot), '查的是下载落地的那块盘，不是根分区: ' + statfsCalls[0]);
  assert.ok(fs.existsSync(statfsCalls[0]), '查的目录必须存在，否则拿不到文件系统: ' + statfsCalls[0]);
  // 下载目录先建好时就直接查它，而不是往上找。
  fs.mkdirSync(downloadsDir, {recursive: true});
  statfsCalls.length = 0;
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10)); await new Promise(r=>setTimeout(r,80));
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'space-2',content:'',attachments:[{url:'https://example.invalid/download/a.png',size:PNG.length,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  send('space-2-go','处理'); await new Promise(r=>setTimeout(r,250));
  assert.deepEqual(statfsCalls, [downloadsDir], '目录已存在时查的就是它自己');
  child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'收到。'}]}})+String.fromCharCode(10));
  child.stdout.write(JSON.stringify({type:'agent_settled'})+String.fromCharCode(10)); await new Promise(r=>setTimeout(r,80));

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
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'img-with-ask',content:'',attachments:[{url:'https://example.invalid/download/a.png',size:PNG.length,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,80));
  const ask2 = replies.find(r=>r.msg_id==='img-with-ask');
  assert.ok(ask2 && !/[0-9a-f]{8}/.test(ask2.content), 'no code is printed: ' + (ask2 && ask2.content));
  const before2 = newInputFor(child).length;
  send('img-with-ask-go','处理，提取出兑换码');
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
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'crowd-1',content:'',attachments:[{url:'https://example.invalid/download/a.png',size:PNG.length,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,120));
  await settle();
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'crowd-2',content:'',attachments:[{url:'https://example.invalid/download/b.mp4',size:2048,content_type:'video/mp4'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,120));
  await settle();
  const before4 = newInputFor(child).length;
  send('nocode-many','处理 提取兑换码');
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
  send('nocode-pick','处理 2');
  await new Promise(r=>setTimeout(r,250));
  assert.ok(/"type":"prompt"/.test(newInputFor(child).slice(beforeNum)),
    '处理 2 must download the second one');

  // --- "处理" and "否" alone are the whole vocabulary ---------------------
  // Asking someone to copy eight hex digits to accept a download they just started
  // is friction with no safety value: the code identifies a file, it is not a
  // confirmation gesture. "否" must work too, and it collides with the approval
  // denial word -- an approval branch placed first answered a declined photo with
  // "现在没有待处理的审批", which is the wrong question's answer.
  //
  // Earlier blocks left several attachments pending, so they are declined first:
  // with more than one waiting, a bare 处理 is ambiguous by design and the check
  // below would be measuring that instead.
  // One "否" clears every offer, so one is enough.
  await clearPending();

  child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'好的。'}]}})+'\n');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
  await new Promise(r=>setTimeout(r,100));
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'bare-go',content:'',attachments:[{url:'https://example.invalid/download/a.png',size:PNG.length,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,100));
  const bareAsk = replies.find(r=>r.msg_id==='bare-go');
  assert.ok(bareAsk && /回复“处理”/.test(bareAsk.content), 'the prompt offers one word: ' + (bareAsk && bareAsk.content));
  const beforeBare = newInputFor(child).length;
  send('bare-go-yes','处理');
  await new Promise(r=>setTimeout(r,250));
  const barePayload = newInputFor(child).slice(beforeBare);
  assert.ok(/"type":"prompt"/.test(barePayload), 'a bare 处理 downloads and asks: ' + barePayload.slice(0, 120));
  const bareSent = JSON.parse(barePayload.trim().split('\n').filter(Boolean).pop() || '{}');
  assert.ok(Array.isArray(bareSent.images) && bareSent.images.length === 1,
    'a bare 处理 must still send the image');

  // "否" declines the download, not an approval that does not exist.
  child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'好的。'}]}})+'\n');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
  await new Promise(r=>setTimeout(r,100));
  socket.message({t:'C2C_MESSAGE_CREATE',d:{id:'bare-no',content:'',attachments:[{url:'https://example.invalid/download/a.png',size:PNG.length,content_type:'image'}],author:{user_openid:'owner'}}});
  await new Promise(r=>setTimeout(r,100));
  const beforeNo = newInputFor(child).length;
  send('bare-no-go','否');
  await new Promise(r=>setTimeout(r,150));
  const noReply = replies.find(r=>r.msg_id==='bare-no-go');
  assert.ok(noReply && /已忽略/.test(noReply.content),
    '否 must decline the download, not answer about approvals: ' + (noReply && noReply.content));
  assert.ok(!/待处理的审批/.test(noReply && noReply.content),
    'a declined photo is not an approval decision');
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
  assert.ok(hugeAsk && /回复“处理”/.test(hugeAsk.content),
    'the oversized image still asks first: ' + (hugeAsk && hugeAsk.content));
  const beforeHuge = newInputFor(child).length;
  send('img-huge-go','处理');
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
  assert.ok(replies.some(r=>r.msg_id==='busyreload' && r.content.includes('上一个任务还没结束')), '/reload reports busy: ' + JSON.stringify(replies.filter(r=>r.msg_id==='busyreload')));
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
  assert.ok(replies.some(r=>r.msg_id==='upd-busy' && r.content.includes('上一个任务还没结束')),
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

  // --- a long turn says it is still running -------------------------------
  // QQ has no typing indicator, so a turn that runs for minutes looked exactly like
  // a dead bridge: nothing arrived until the answer. The delays are read when the
  // turn starts, so the test shortens them instead of waiting fifteen seconds.
  process.env.PI_PROGRESS_MS = '80';
  process.env.PI_PROGRESS_REMIND_MS = '300';
  const beforeNotice = replies.length;
  send('slow-task','跑个长任务'); await new Promise(r=>setTimeout(r,220));
  let slow = replies.filter(r=>r.msg_id==='slow-task');
  assert.equal(slow.length, 1, 'one notice while the turn runs: ' + JSON.stringify(replies.slice(beforeNotice)));
  assert.match(slow[0].content, /正在跑|还在跑/, 'the notice says the task is running: ' + slow[0].content);
  await new Promise(r=>setTimeout(r,300));
  slow = replies.filter(r=>r.msg_id==='slow-task');
  assert.equal(slow.length, 2, 'a reminder follows while it is still open: ' + JSON.stringify(slow));
  child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'长任务做完了'}]}})+'\n');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
  await new Promise(r=>setTimeout(r,150));
  slow = replies.filter(r=>r.msg_id==='slow-task');
  assert.equal(slow[slow.length-1].content, '长任务做完了', 'the answer still arrives last');
  assert.equal(slow.length, 3, 'no notice after the answer: ' + JSON.stringify(slow));
  for (let i=0;i<20;i++) await tick();

  // An approval prompt is already a sign of life, and it is a question: a notice
  // next to it would talk over the thing the user has to answer.
  process.env.PI_PROGRESS_REMIND_MS = '5000';
  send('slow-approval','删点东西'); await tick();
  child.stdout.write(JSON.stringify({type:'extension_ui_request',method:'confirm',title:APPROVAL_TITLE,id:'ui-slow',message:'删除临时目录'})+'\n');
  await new Promise(r=>setTimeout(r,250));
  const prompted = replies.filter(r=>r.msg_id==='slow-approval');
  assert.equal(prompted.length, 1, 'the prompt is the only message while it waits: ' + JSON.stringify(prompted));
  assert.match(prompted[0].content, /回复“同意/, 'the approval prompt is shown');
  send('slow-approval-yes','同意'); await new Promise(r=>setTimeout(r,120));
  child.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
  for (let i=0;i<20;i++) await tick();

  // A notice must not take a slot the answer needs: the platform accepts four
  // passive replies per user message, and a long answer already uses all four.
  send('slow-long','讲个长故事'); await new Promise(r=>setTimeout(r,220));
  assert.ok(replies.some(r=>r.msg_id==='slow-long'), 'the notice is sent before a long answer');
  child.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'字'.repeat(7000)}]}})+'\n');
  child.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
  await new Promise(r=>setTimeout(r,200));
  const budgeted = replies.filter(r=>r.msg_id==='slow-long');
  assert.equal(budgeted.length, 4, 'a notice plus three chunks stays inside the budget: ' + budgeted.length);
  assert.match(budgeted[budgeted.length-1].content, /（内容过长，已截断）$/, 'the lost tail is still announced');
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

  delete process.env.PI_PROGRESS_MS;
  delete process.env.PI_PROGRESS_REMIND_MS;

  child.kill(); console.log('QQ gateway busy/approval regression passed');

  // --- several accounts on one bot ---------------------------------------
  // A second bridge instance, because the whitelist is read once at start: the one
  // above runs without `user_ids` (the single-account shape), this one with a guest.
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
    fs.writeFileSync(multiPath,JSON.stringify({qq:{...qqConfig.qq,user_ids:['guest','guest+one==']}}));
    const context2 = {
      ...context, WebSocket: Socket2,
      require(name) {
        if (name.endsWith('/lib/config.js')) return {config:{...realRequire(name).config,platformConfig:multiPath},readSettings:()=>JSON.parse(fs.readFileSync(multiPath))};
        if (name === 'child_process') return {spawn: spawn2, execFile: (file, args, options, callback) => { if (args[0]?.endsWith('access.py')) return realRequire('child_process').execFile(file,args,options,callback); if (typeof options === 'function') callback = options; exec2.push({file, args}); callback(null, {stdout: '', stderr: ''}); }};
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
    // Every account the whitelist names gets its own child and its own session
    // directory; the owner is implicit, so an existing install changes nothing.
    send2('m-owner', '你好'); await new Promise(r=>setTimeout(r,120));
    assert.equal(siblings.length, 1, 'the first message starts one child');
    assert.equal(siblings[0].env && siblings[0].env.PI_CHAT_USER, 'owner', 'the owner has a chat of their own');
    assert.ok(/"message":"你好"/.test(siblings[0].written), 'the owner message reached the owner child');
    // 陌生人收到拒绝，主用户只看到账号和一次性的授权码。
    send2('m-stranger', '你好', 'stranger'); await new Promise(r=>setTimeout(r,120));
    assert.ok(replies.some(r => r.msg_id === 'm-stranger' && r.content.includes('没有权限')));
    const requests = () => replies.filter(r => r.destination === '/v2/users/owner/messages' && r.content.includes('/allow '));
    assert.equal(requests().length, 1);
    assert.ok(requests()[0].content.includes('stranger') && !requests()[0].content.includes('你好'));
    const allow = requests()[0].content.match(/\/allow [a-f0-9]+/)[0];
    send2('again', 'again', 'stranger');
    send2('forged', allow, 'guest'); await new Promise(r=>setTimeout(r,100));
    assert.equal(requests().length, 1);
    assert.ok(!replies.some(r=>r.msg_id==='again'), 'duplicate denied messages consume no sends');
    assert.ok(replies.some(r => r.msg_id === 'forged' && r.content.includes('主用户')));
    assert.equal(siblings.length, 1, 'an unlisted account does not start a child');
    assert.ok(rejectedLogs.some(l => l.includes('忽略未授权账号 stranger')), 'the id is logged so it can be added');
    // Everybody in the whitelist already drives the machine as root, so the service
    // commands are not reserved to one of them: a rank that buys nothing is a rank
    // that only makes the first account harder to replace.
    exec2.length = 0;
    send2('m-restart', '/restart', 'guest'); await new Promise(r=>setTimeout(r,150));
    assert.ok(replies.some(r => r.msg_id === 'm-restart' && r.content === REPLIES.restarting), 'the guest is told the service is going down: ' + JSON.stringify(replies.filter(r=>r.msg_id==='m-restart')));
    assert.deepEqual(exec2.filter(c => c.file === '/usr/bin/systemctl').map(c => c.args && c.args.join(' ')), ['--no-block restart pi-qq.service'], 'the guest can restart the service');
    exec2.length = 0;
    send2('m-update', '/update keep', 'guest'); await new Promise(r=>setTimeout(r,250));
    assert.ok(replies.some(r => r.msg_id === 'm-update' && r.content === REPLIES.updating), 'the guest can update the installation: ' + JSON.stringify(replies.filter(r=>r.msg_id==='m-update')));
    assert.ok(exec2.some(c => String((c.args || [])[0] || '').endsWith('update.py')), 'the guest update actually ran');
    // Busy is per conversation: the owner's running turn must not refuse the guest.
    const ownerTurn = siblings[0];
    send2('m-guest', '帮我看下磁盘', 'guest'); await new Promise(r=>setTimeout(r,120));
    assert.equal(siblings.length, 2, 'the guest gets a child of their own');
    assert.equal(siblings[1].env && siblings[1].env.PI_CHAT_USER, 'guest', 'and a session directory of their own');
    assert.equal(siblings[1].env && siblings[1].env.PI_CHAT_ID, 'guest', 'and the id itself, for reminders');
    assert.notStrictEqual(siblings[1], ownerTurn, 'the guest does not share the owner child');
    assert.ok(!ownerTurn.written.includes('帮我看下磁盘'), 'the guest message did not reach the owner child');
    assert.ok(/"message":"帮我看下磁盘"/.test(siblings[1].written), 'the guest message reached the guest child: ' + siblings[1].written.slice(-120));
    assert.ok(!replies.some(r => r.msg_id === 'm-guest' && r.content.includes('上一个任务还没结束')), 'a running turn elsewhere is not this chat\'s busy flag');
    // An approval prompt is only answerable in the conversation that was asked: the
    // guest's running turn is the one that asks, and the owner's "同意" must not
    // approve a command the guest asked for.
    const guestChild = siblings[1];
    guestChild.stdout.write(JSON.stringify({type:'extension_ui_request', id:'approval-1', method:'confirm', title: APPROVAL_TITLE, message:'rm -rf /tmp/x'})+'\n');
    await new Promise(r=>setTimeout(r,150));
    assert.ok(replies.some(r => r.msg_id === 'm-guest' && r.content.includes('同意')), 'the prompt goes to the chat that asked: ' + JSON.stringify(replies.filter(r=>r.msg_id==='m-guest')));
    assert.ok(!replies.some(r => r.msg_id === 'm-owner' && r.content.includes('同意')), 'the prompt did not go to another chat');
    send2('m-owner-yes', '同意', 'owner'); await new Promise(r=>setTimeout(r,120));
    assert.ok(replies.some(r => r.msg_id === 'm-owner-yes' && r.content === REPLIES.approval_none), 'a forwarded approval is not the owner\'s to give');
    assert.ok(!guestChild.written.includes('extension_ui_response'), 'the guest approval was not answered from another chat');
    send2('m-guest-yes', '同意', 'guest'); await new Promise(r=>setTimeout(r,120));
    assert.ok(guestChild.written.includes('"confirmed":true'), 'the asking chat can approve: ' + guestChild.written.slice(-200));
    // An openid that cannot be a directory name still has to be reachable: the
    // session directory gets a digest, the reminder address gets the openid itself.
    // Sending to the digest would deliver the reminder to nobody.
    send2('m-digest', '你好', 'guest+one=='); await new Promise(r=>setTimeout(r,150));
    const digestChild = siblings[siblings.length - 1];
    // Read the launch before settling: an assertion thrown here would leave the
    // harness waiting for a turn nothing will ever answer, and the failure would
    // surface as a timeout instead of the sentence that explains it.
    const digestEnv = {...((digestChild && digestChild.env) || {})};
    const ownChild = digestChild !== guestChild;
    if (digestChild) settle(digestChild);
    settle(guestChild); settle(ownerTurn);
    await new Promise(r=>setTimeout(r,200));
    assert.ok(ownChild, 'a third account gets its own child');
    assert.equal(digestEnv.PI_CHAT_USER, chatToken('guest+one=='),
      'the session directory is a token, not a path');
    assert.notEqual(digestEnv.PI_CHAT_USER, 'guest+one==', 'an id with + and = cannot be a directory name');
    assert.equal(digestEnv.PI_CHAT_ID, 'guest+one==',
      'the reminder address is the openid itself');
    failActive = true;
    send2('blocked-active', 'test', 'other'); await new Promise(r=>setTimeout(r,100));
    failActive = false;
    send2('owner-next', '/start'); await new Promise(r=>setTimeout(r,100));
    const fallback = replies.find(r => r.msg_id === 'owner-next' && r.content.includes('other'));
    assert.ok(fallback && fallback.destination === '/v2/users/owner/messages');
    const deny = fallback.content.match(/\/deny [a-f0-9]+/)[0];
    send2('deny', deny);
    send2('replay', deny.replace('/deny','/allow'));
    send2('grant', allow);
    for (let i=0;i<100 && !replies.some(r=>r.msg_id==='grant');i++) await tick();
    assert.ok(replies.some(r=>r.msg_id==='deny' && r.content.includes('已拒绝账号 other')));
    assert.ok(replies.some(r=>r.msg_id==='replay' && r.content.includes('申请已失效')));
    assert.ok(replies.some(r => r.msg_id === 'grant' && r.content.includes('已添加账号 stranger')));
    assert.deepEqual(JSON.parse(fs.readFileSync(multiPath)).qq.user_ids,['guest','guest+one==','stranger']);
    send2('granted', 'hi', 'stranger'); await new Promise(r=>setTimeout(r,150));
    assert.equal(siblings.at(-1).env.PI_CHAT_ID,'stranger');
    settle(siblings.at(-1));
    fs.writeFileSync(multiPath,JSON.stringify({qq:{...qqConfig.qq,user_ids:['guest']}}));
    send2('revoked', 'after-revocation', 'stranger'); await tick();
    assert.ok(!siblings.at(-1).written.includes('after-revocation'));
    console.log('QQ multi-user isolation passed');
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
