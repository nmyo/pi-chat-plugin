'use strict';
const fs = require('fs');
const {spawn, execFile} = require('child_process');
const httpsClient = require('https');
const crypto = require('crypto');
const {promisify} = require('util');
const execFileAsync = promisify(execFile);
const readline = require('readline');
const path = require('path');
// The bridge lives in bridges/; shared modules and data files sit at the repo root.
const ROOT = path.join(__dirname, '..');
const {config: paths, readSettings} = require(path.join(ROOT, 'lib', 'config.js'));
const {readCredential} = require(path.join(ROOT, 'lib', 'credentials.js'));
const {chatToken, validGroupEvent, boundGroup, ChatStates} = require(path.join(ROOT, 'lib', 'chat-state.js'));
const modelCommand = require(path.join(ROOT, 'lib', 'model-command.js'));
const qqMedia = require('./qq-media');
// Everything below assumes the host is configured. When it is not, say which
// file is wrong and how to fix it, then stop: a stack trace on stderr reads as a
// crash to a person and gives an agent nothing to act on.
function loadStartupConfig(settings=readSettings()) {
  const platform = settings.qq;
  if (!platform || typeof platform !== 'object') {
    throw new Error('平台配置里没有 qq 这一段。加上 {"qq": {"appid_file": ..., "secret_file": ..., "user_openid_file": ..., "session_dir": ...}}，字段说明见 docs/deployment.md 第 3 节。');
  }
  const readLegacy = (file, what) => {
    if (!file) throw new Error(`qq 配置缺 ${what} 文件路径。`);
    try {
      const value = readCredential(paths.agentDir,file).trim();
      if (!value) throw new Error(`文件是空的`);
      return value;
    } catch (error) {
      throw new Error(`读不了 qq 的 ${what}（${file}）：${error.message}。请把真实值写进这个文件，权限设成 600。`);
    }
  };
  if (platform.credentials_file) {
    let credentials;
    try { credentials = JSON.parse(readCredential(paths.agentDir,platform.credentials_file)); }
    catch { throw new Error('QQ 凭据文件无法读取，请在 Pi 本机终端重新运行 /qq。'); }
    if (![credentials.appid, credentials.secret, credentials.owner].every(v => typeof v === 'string' && v.trim())) throw new Error('QQ 凭据不完整，请在 Pi 本机终端重新运行 /qq。');
    return {config:platform, appId:credentials.appid.trim(), secret:credentials.secret.trim(), owner:credentials.owner.trim()};
  }
  return {
    config: platform,
    appId: readLegacy(platform.appid_file, 'AppID'),
    secret: readLegacy(platform.secret_file, 'AppSecret'),
    owner: readLegacy(platform.user_openid_file, 'owner openid'),
  };
}

let startup;
try {
  startup = loadStartupConfig();
} catch (error) {
  console.error(`[qq] ${error.message}`);
  process.exit(1);
}
const appId = startup.appId;
const secret = startup.secret;
const owner = startup.owner;
function sameBot(live) { return live.owner===owner && live.appId===appId && live.secret===secret; }
const inbox=require('../lib/qq-groups').groupInbox({appId,owner,config:paths.platformConfig,
  inline:Boolean(process.env.PI_BRIDGE_CONFIG),readSettings,verify:settings=>sameBot(loadStartupConfig(settings)),notify:notifyActive});
let token, expires = 0, session, seq = null, ws, heartbeat, ack = true;
const seen = new Map();
// Everything one conversation owns. A second account made the module-level copies
// shared: one busy flag refused another person's message, and one set of pending
// files let anybody claim somebody else's photo.
let chatSequence = 0;
function submitTurn(state, run, notify) {
  const label = '[qq] chat=' + state.traceId + ' msg=' + (++state.sequence);
  return conversation.enqueue(state, async turn => {
    console.log(label + ' turn=start');
    try { await run(turn); }
    finally { console.log(label + ' turn=end'); }
  }, note => {
    if (note === REPLIES.queued) console.log(label + ' turn=queued');
    return notify(note);
  });
}

const states = new ChatStates({
  max: 3,
  // Never in the middle of a turn: the child keeps the answer being waited for.
  create: id => ({id, child: new Pi(id), busy: false, traceId: ++chatSequence, sequence: 0, pendingMedia: new Map(), lastUsed: Date.now()}),
  dispose: state => state.child.discard(),
  // A child with a request in flight owns the answer being waited for, even for the
  // commands that are not a task (/new, /model): their replies arrive on its stream.
  active: state => state.busy || Boolean(state.child.pending),
});
// A command is a slash followed by letters only; "/etc/hosts" is a path.
const isCommand = text => /^\/[A-Za-z][A-Za-z0-9_-]*$/.test(text.split(/\s+/)[0] || '');
// One QQ message is capped at 1500 characters and a passive reply may send four.
// The truncation notice has to fit inside that budget: a chunk past the limit is
// rejected by the platform, and the rejected one would be the sentence telling the
// user the answer was cut. Counted in code points, not UTF-16 units, so cutting
// cannot split an emoji in half.
const conversation = require(path.join(ROOT,'shared','conversation.js'));
const REPLY_LIMIT = 1500;
const REPLY_MAX_CHUNKS = 4;
const TRUNCATED = '\n（内容过长，已截断）';
const fitOne = text => {
  const chars = Array.from(String(text ?? ''));
  const room = REPLY_LIMIT - Array.from(TRUNCATED).length;
  return chars.length <= REPLY_LIMIT ? chars.join('') : chars.slice(0, room).join('') + TRUNCATED;
};
// The catalog is shared with the Telegram bridge so both list the same commands.
const CATALOG = JSON.parse(fs.readFileSync(path.join(ROOT, 'commands.json'), 'utf8'));
const COMMANDS = CATALOG.commands;
const SCHEDULE_HINT = new RegExp(CATALOG.schedule_pattern, 'i');
// Attachment wording is shared with the Telegram bridge for the same reason: two
// copies drift, and the drift is silent (the model answers by guessing).
const MEDIA_PROMPTS = JSON.parse(fs.readFileSync(path.join(ROOT, 'shared', 'media-prompts.json'), 'utf8'));
const MEDIA_KIND = {photo: 'image', voice: 'audio', video_note: 'video', animation: 'video'};
// QQ reports a MIME type for media (image/jpeg) and a bare tag for the rest
// (voice), so the kind comes from the prefix, not equality.
const mediaKindOf = kind => {
  if (MEDIA_KIND[kind]) return MEDIA_KIND[kind];
  if (MEDIA_PROMPTS.kinds[kind]) return kind;
  const ct = String(kind || '').toLowerCase();
  if (ct.startsWith('image/') || ct === 'image') return 'image';
  if (ct.startsWith('video/') || ct === 'video') return 'video';
  if (ct.startsWith('audio/') || ct === 'voice' || ct === 'audio') return 'audio';
  return 'file';
};
const mediaLabel = kind => MEDIA_PROMPTS.kinds[mediaKindOf(kind)].label;
// One line naming a limit the user can act on, phrased identically to the Python
// bridge so a photo refused on one platform is refused in the same words on the other.
const mediaTooLargeReason = () => MEDIA_PROMPTS.solver_too_large
  .replace('{mb}', String(MEDIA_PROMPTS.solver_image_mb || 20));
function mediaPrompt(kind, filePath, caption, handling, frames) {
  const k = mediaKindOf(kind);
  let body = MEDIA_PROMPTS.kinds[k].body;
  let text;
  if (k === 'video' && frames && Number(frames.frames) > 0) {
    body = MEDIA_PROMPTS.kinds.video.frames_body || body;
    text = body
      .split('{path}').join(filePath)
      .split('{frames}').join(String(Number(frames.frames) || 0))
      .split('{duration}').join((Number(frames.duration) || 0).toFixed(1))
      .split('{width}').join(String(Number(frames.width) || 0))
      .split('{height}').join(String(Number(frames.height) || 0));
  } else {
    text = body.split('{path}').join(filePath);
  }
  // A caption came with the file; `handling` came after the confirmation. They are
  // different sentences from different messages, so each keeps its own label.
  const c = String(caption || '').trim();
  if (c) text += '\n' + MEDIA_PROMPTS.caption_label + c;
  const h = String(handling || '').trim();
  if (h) text += '\n' + MEDIA_PROMPTS.handling_label + h;
  return text;
}
// "处理" accepts the download; anything after it is the instruction for that file.
// Matching the whole message as an equality dropped every trailing sentence, so the
// message fell through to the model as an ordinary task with no image and it went
// hunting for a file named after the code. A leading eight-hex token is a code (the
// key of the pending map) and a small number is the position the ambiguity reply
// listed, marked "#N" so it can never be mistaken for one. The rule is mirrored in
// shared/media.py, and tests/test_media.py pins the two together.
function parseConfirmation(text) {
  const m = /^\s*(?:处理|處理|同意|yes|y|是)(?=[\s:：,，]|$)\s*[:：,，]?\s*(?:([0-9a-fA-F]{8}|[0-9]{1,2})\s*)?(?:[，,。.、:：\-—]\s*)?([\s\S]*)$/i.exec(String(text || ''));
  if (!m) return null;
  let code = m[1] ? m[1].toLowerCase() : null;
  if (code !== null && code.length < 8) code = '#' + code;
  return {code, handling: m[2].trim()};
}
// Which pending attachment a "处理 [<code>] <instruction>" refers to. An explicit
// code has to still be alive, so a stale one is reported instead of being applied to
// whatever else is waiting. Without a code the answer is the only live attachment,
// AMBIGUOUS when several are waiting, and null when none is: choosing between two
// would download the wrong file.
const AMBIGUOUS = Symbol('ambiguous');
// Scoped to the chat that is asking: a code from another conversation is not this
// user's file to claim, and counting it would call an unambiguous "处理" ambiguous.
const liveMediaCodes = state => [...state.pendingMedia.keys()];
// Shared with the Telegram bridge (shared/media.py::select_pending) so the two cannot
// disagree about which file "处理 2" means. A bare number is "#N", arrival order.
function selectPending(selector, live) {
  if (selector === null || selector === undefined) {
    if (!live.length) return null;
    return live.length === 1 ? live[0] : AMBIGUOUS;
  }
  if (String(selector).startsWith('#')) {
    const index = Number(String(selector).slice(1)) - 1;
    return index >= 0 && index < live.length ? live[index] : null;
  }
  return live.includes(selector) ? selector : null;
}
const liveMediaCode = (state, selector) => selectPending(selector, liveMediaCodes(state));
// The waiting files in arrival order, named so the list can be counted.
const liveMediaLabels = state => liveMediaCodes(state)
  .map(code => MEDIA_PROMPTS.kinds[mediaKindOf(state.pendingMedia.get(code).att.content_type)].label);
const isDecline = text => MEDIA_PROMPTS.decline_words
  .includes(String(text || '').trim().toLowerCase());
// The real image type, from the magic bytes: QQ reports 'image' with no subtype,
// and a PNG labelled image/jpeg is rejected or misread by providers.
function imageMime(raw) {
  const head = raw.subarray(0, 12);
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head.subarray(0, 6).toString('latin1') === 'GIF87a' || head.subarray(0, 6).toString('latin1') === 'GIF89a') return 'image/gif';
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && raw.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (head[0] === 0x42 && head[1] === 0x4d) return 'image/bmp';
  return 'image/jpeg';
}
const CONFIRM_OVER_MB = Number(MEDIA_PROMPTS.confirm_over_mb || 10);
const needsConfirmation = size => Number(size || 0) > CONFIRM_OVER_MB * 1024 * 1024;
const confirmPrompt = (kind, size, token, context) => MEDIA_PROMPTS.confirm
  .split('{label}').join(mediaLabel(kind))
  .split('{mb}').join(((Number(size) || 0) / 1048576).toFixed(1))
  .split('{token}').join(token)
  // Same rule as the Telegram bridge: what the model will be told is shown before
  // the download is confirmed, or the user approves a question they cannot see.
  .split('{context}').join(context ? '\n' + context : '');
const KNOWN_COMMANDS = COMMANDS.map(c => c.name);
// Sentences both bridges can send in the same situation have one home, for the same
// reason the command catalog does: a second copy drifts, and the drift shows up as
// one platform explaining a failure differently from the other.
const REPLIES = JSON.parse(fs.readFileSync(path.join(ROOT, 'shared', 'replies.json'), 'utf8'));
// 阈值和覆盖值的解析各只有一处：两个 JS 桥接都从这里拿，写错的值回落共享值。
const {idleMs: childIdleMs} = require('../shared/child-lifecycle');
const builtinCommand = require('../lib/builtin-command');
// The catalog's commands, then the Pi builtins chat can run (lib/builtin-command.js):
// without the second half nobody would guess that /session works from a chat window.
const HELP_TEXT = [...COMMANDS.filter(c => c.help).map(c => `${c.name} ${c.help}`), ...builtinCommand.helpLines(),
  '/groupmodel 群标识 [编号或服务商/模型或default] 查看或设置群模型','/groups 查看已绑定群和申请','/bind 审批码 批准绑定','/unbind 群标识 解除绑定'].join('\n');
const BUSY_TEXT = REPLIES.busy;
// Environment overrides the launcher understands; anything else is not forwarded.
const BRIDGE_ENV = ['PI_MODEL_ENDPOINTS', 'PI_DEFAULT_PROVIDER', 'PI_DEFAULT_MODEL', 'PI_MODEL_STATE_FILE', 'PI_BRIDGE_CONFIG', 'PI_PLATFORM_CONFIG', 'PI_AGENT_DIR', 'PI_BRIDGE_STATE_DIR'];
// The only requests that wait for a human. Everything else Pi sends is either a
// notify (shown as text) or a one-way decoration for a TUI this channel does not
// have. Listing them means a new RPC method falls through to the visible refusal
// instead of being silently answered with a fabricated response.
const INTERACTIVE_METHODS = new Set(['confirm','select','input','editor']);
// Shared with extensions/send-file.mjs: the model asks to send a local file, and the
// bridge intercepts this confirmation to upload and send it instead of showing a UI.
const SEND_FILE_TITLE = 'pi-chat-bridge:send-file';
// Replies are sent after the model finishes, which routinely takes longer than the
// global fetch pool keeps an idle connection (measured: reuse stops at ~4s, and a
// stuck reply then costs a new DNS lookup and TLS handshake, 0.7-1.6s). A dedicated
// keep-alive agent plus a warm-up request keeps the reply path at ~250-350ms.
const keepAliveAgent = new httpsClient.Agent({keepAlive:true, maxSockets:8, keepAliveMsecs:30000});
function request(url, options={}) {
  const body = options.body;
  let deadline;
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = httpsClient.request({
      hostname: target.hostname, path: target.pathname + target.search,
      method: options.method || 'GET', headers: options.headers || {},
      agent: keepAliveAgent, timeout: 20000,
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      let bytes = 0;
      res.on('error',reject);
      res.on('aborted',()=>reject(Error('response aborted')));
      res.on('data', chunk => {
        bytes += require('node:buffer').Buffer.byteLength(chunk);
        if (bytes > 1024 * 1024) { reject(Error('response too large')); req.destroy(); return; }
        raw += chunk;
      });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error('HTTP ' + res.statusCode));
        try { resolve(JSON.parse(raw)); } catch { reject(new Error('Invalid JSON')); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    deadline = setTimeout(()=>{reject(Error('timeout')); req.destroy();},20000);
    // Never log the body: it can carry a token or message text.
    if (body) req.write(body);
    req.end();
  }).finally(()=>clearTimeout(deadline));
}
const http = request;
// The TLS session and DNS entry for the API host are refreshed while idle so the
// first reply after a quiet period does not pay for them.
const keepAliveTimer = setInterval(() => {
  request('https://api.bot.qq.com/').catch(() => {});
}, 20000);
keepAliveTimer.unref();
let tokenRefresh;
async function getToken() {
  if (token && Date.now() < expires) return token;
  tokenRefresh ??= refreshToken().finally(() => { tokenRefresh = null; });
  return tokenRefresh;
}
async function refreshToken() {
  const r = await http('https://api.bot.qq.com/app/getAppAccessToken', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({appId,clientSecret:secret})});
  if (!r.access_token) throw new Error('Missing access token');
  token = r.access_token; expires = Date.now() + Math.max(0, Number(r.expires_in)-300)*1000; return token;
}
// QQ passive replies are bound to the user message that triggered them and are
// limited in number. Every message keeps its own sequence counter so a later reply
// never consumes the task result's last allowed reply.
const replySeq = new Map();
function nextSeq(msgId) {
  const next = (replySeq.get(msgId) || 0) + 1;
  replySeq.set(msgId, next);
  if (replySeq.size > 500) replySeq.delete(replySeq.keys().next().value);
  return next;
}
async function postReply(auth, to, msgId, seq, content) {
  return http('https://api.bot.qq.com/v2/'+to+'/messages', {method:'POST',headers:{Authorization:'QQBot '+auth,'Content-Type':'application/json'},body:JSON.stringify({msg_type:0,msg_id:msgId,msg_seq:seq,content})});
}
async function reply(msg, text) {
  const to = msg.group_openid ? 'groups/'+encodeURIComponent(msg.group_openid) : 'users/'+encodeURIComponent(owner);
  const auth = await getToken();
  // Last resort, as in the Telegram sender: an empty message is rejected by the API,
  // and the same sentence is what the other platform would have said.
  text = text || REPLIES.empty_answer;

  // Earlier replies to this user message spend part of the four allowed, so the
  // answer gets what is left instead of a rejected last chunk.
  const budget = Math.max(1, REPLY_MAX_CHUNKS - (replySeq.get(msg.id) || 0));
  const chunks = conversation.split(text, REPLY_LIMIT, budget);
  // The last surviving chunk is trimmed to make room for the truncation marker rather
  // than appended to: it arrives at the limit already (fitOne would leave it alone),
  // and a message past the limit is rejected -- taking the marker with it.
  if (chunks.length > budget) {
    chunks.length = budget;
    chunks[budget - 1] = Array.from(chunks[budget - 1])
      .slice(0, REPLY_LIMIT - Array.from(TRUNCATED).length).join('') + TRUNCATED;
  }
  for (const chunk of chunks) {
    const seq = nextSeq(msg.id);
    try {
      await postReply(auth, to, msg.id, seq, chunk);
    } catch (err) {
      // A failed passive reply is retried once with a fresh sequence number; the
      // reason is a fixed category so no message content reaches the log.
      console.error('Reply send failed, retrying: ' + (err && err.code ? err.code : 'request'));
      await postReply(auth, to, msg.id, nextSeq(msg.id), chunk);
    }
  }
}

// Scheduled QQ messages cannot reply to a user message (the passive id expires),
// so they use the active-send endpoint. It requires the bot to have been granted
// active-message permission; failure is reported, never silently dropped.
// The send_file tool runs inside the child and blocks on an RPC confirmation. The
// bridge intercepts that confirmation, uploads the local file with QQ's chunked
// media API and sends msg_type=7 to the user who started this turn.
async function sendQQFile(payload, msg) {
  if (!msg || !msg.id) throw Error('没有正在处理的 QQ 消息');
  if (msg.group_openid) throw Error('QQ 群聊暂不支持发送文件');
  const inspected = qqMedia.inspectOutboundFile(payload.path, paths.agentDir);
  const remainingBefore = REPLY_MAX_CHUNKS - (replySeq.get(msg.id) || 0);
  // A media reply and the task's final text each need a passive reply slot.
  if (remainingBefore < 2) throw Error('QQ 回复次数不足，无法发送文件');
  const auth = await getToken();
  const uploaded = await qqMedia.uploadQQFile({
    filePath: inspected.real, agentDir: paths.agentDir, openid: owner, token: auth,
  });
  const to = 'users/' + encodeURIComponent(owner);
  const caption = typeof payload.caption === 'string' ? payload.caption.trim() : '';
  if (caption && remainingBefore >= 3) {
    const seq = nextSeq(msg.id);
    try { await postReply(auth, to, msg.id, seq, fitOne(caption)); }
    catch (err) { console.error('[qq] 文件说明发送失败: ' + (err && err.code ? err.code : 'request')); }
  }
  const remaining = REPLY_MAX_CHUNKS - (replySeq.get(msg.id) || 0);
  if (remaining < 1) throw Error('QQ 回复次数不足，无法发送文件');
  const postMedia = seq => http('https://api.bot.qq.com/v2/' + to + '/messages', {
    method: 'POST',
    headers: {Authorization: 'QQBot ' + auth, 'Content-Type': 'application/json'},
    body: JSON.stringify({msg_type: 7, media: {file_info: uploaded.fileInfo}, msg_id: msg.id, msg_seq: seq}),
  });
  try { await postMedia(nextSeq(msg.id)); }
  catch (err) {
    console.error('[qq] 媒体回复失败，重试: ' + (err && err.code ? err.code : 'request'));
    await postMedia(nextSeq(msg.id));
  }
  return uploaded;
}

async function notifyActive(text, to) {
  const auth = await getToken();
  if (to!==owner) throw Error('invalid recipient');
  const url = 'https://api.bot.qq.com/v2/users/' + encodeURIComponent(to) + '/messages';
  // An active message has no msg_id to answer with, so it stays a single message:
  // the same clamp drops the tail and says so instead of cutting mid-sentence.
  return http(url, {method:'POST',headers:{Authorization:'QQBot '+auth,'Content-Type':'application/json'},body:JSON.stringify({msg_type:0,content:fitOne(text)})});
}

class Pi {
  // One child per chat: a shared child resumes whichever session was written last,
  // which is another person's conversation.
  constructor(chat) { this.chat = chat; this.proc = null; this.pending = null; this.idleTimer = null; }
  // Between messages the child is only the Pi runtime's memory: nothing in it is
  // needed to answer the next one, because a message starts a fresh child anyway
  // when this one is gone. Same operation as /reload's discard, on a timer.
  armIdle() {
    this.clearIdle();
    this.idleTimer = setTimeout(() => { this.idleTimer = null; this.discard(); }, childIdleMs());
    this.idleTimer.unref();
  }
  clearIdle() { if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; } }
  start() {
    this.clearIdle();
    const args=[path.join(ROOT,'pi-launch.js'),'qq'];
    // Pi reads its own provider credentials from the shared agent directory;
    // the bridge never reads, copies or echoes them.
    // Only the bridge's own overrides are forwarded: an inherited PI_SESSION_FILE or
    // PI_MODEL must not steer the child's session or model.
    // The child inherits only what it needs; the bridge's own overrides are added
    // from BRIDGE_ENV below. HOME stays as given so Pi finds its own agent dir.
    const env={HOME:process.env.HOME||'/root',PATH:process.env.PATH||'/usr/local/bin:/usr/bin:/bin',LANG:process.env.LANG||'C.UTF-8'};
    for (const key of BRIDGE_ENV) if (process.env[key] !== undefined) env[key]=process.env[key];
    env.PI_CHAT_USER = chatToken(this.chat);
    if (this.chat!==owner) {
      env.PI_QQ_GROUP='1';
      if(this.groupModel) env.PI_QQ_GROUP_MODEL=this.groupModel;
    }
    else {
      env.PI_CHAT_ID = owner;
      env.PI_REMINDER_BOT = appId;
    }
    this.proc=spawn(paths.node,args,{cwd:ROOT,env,detached:true,stdio:['pipe','pipe','ignore']});
    const proc=this.proc;
    readline.createInterface({input:proc.stdout,crlfDelay:Infinity}).on('line',line=>{
      let e; try { e=JSON.parse(line); } catch { return; }
      const p=this.pending; if (this.proc!==proc || !p) return;
      if(e.type==='extension_ui_request') {
        if(this.chat!==owner) {
          if(INTERACTIVE_METHODS.has(e.method)) {
            proc.stdin.write(JSON.stringify({type:'extension_ui_response',id:e.id,confirmed:false,cancelled:true})+'\n');
            p.text.push(REPLIES.request_not_shown);
          }
          return;
        }
        if(e.method==='notify') p.text.push(e.message || '');
        // Fire-and-forget requests (setWidget, setStatus, setTitle, set_editor_text)
        // ask no question: Pi sends them to decorate a TUI this channel does not
        // have. Answering them told the user "a request was skipped" on every
        // web-search status update, about a prompt that never needed an answer.
        // Anything that is neither a notify nor waiting for a human is ignored the
        // same way.
        else if(!INTERACTIVE_METHODS.has(e.method)) {}
        else if(e.method==='confirm' && e.title===SEND_FILE_TITLE) {
          const respond = confirmed => {
            if(this.proc!==proc || this.pending!==p) return;
            try { proc.stdin.write(JSON.stringify({type:'extension_ui_response',id:e.id,confirmed:!!confirmed,cancelled:false})+'\n'); } catch {}
          };
          let payload=null;
          try { payload=JSON.parse(e.message || ''); } catch {}
          if(!payload || typeof payload.path!=='string' || !payload.path) {
            console.error('[qq] 发送文件失败: invalid_request');
            respond(false);
          } else {
            sendQQFile(payload, p.msg).then(()=>respond(true), err=>{
              console.error('[qq] 发送文件失败: ' + (err && (err.qqCode || err.status || err.code || err.message) || 'request'));
              respond(false);
            });
          }
        }
        else {
          // A request that cannot be presented is refused explicitly so the task
          // does not wait forever; the reason is surfaced in the task result.
          // The method and title go to stderr so an operator can find which
          // extension asked. The body is left out deliberately: a prompt can carry
          // file paths or a command line, and this log lands in the journal.
          console.error(`[qq] UI request not shown: method=${e.method} title=${String(e.title||'').slice(0,120)}`);
          proc.stdin.write(JSON.stringify({type:'extension_ui_response',id:e.id,confirmed:false,cancelled:true})+'\n');
          p.text.push(REPLIES.request_not_shown);
        }
      }
      if(e.type==='response' && e.id==='qq') {
        // A command is not a turn: its failure says nothing about the child's health,
        // so it is reported to the caller instead of discarding the child.
        if(p.raw) return this.finish(e);
        if (!e.success) {
          // A failed turn is not transient: this child read its session once at
          // start, so it keeps failing after the file on disk is repaired. Drop it
          // so the next message starts a fresh one.
          this.discard();
          return this.finish(REPLIES.turn_failed);
        }
        if(e.data?.disposition==='handled') return this.finish(p.text.join('\n') || REPLIES.empty_answer);
      }
      if(e.type==='message_end' && e.message?.role==='assistant') {
        for(const c of e.message.content||[]) if(c.type==='text') p.text.push(c.text);
        if(e.message.errorMessage) p.errors.push(e.message.errorMessage);
      }
      if(e.type==='agent_settled') this.finish(p.text.join('\n') || (p.errors.length ? REPLIES.model_no_output : REPLIES.empty_answer));
    });
    const died=()=>{
      if(this.proc!==proc) return;
      const reconnect=this.pending && !this.pending.raw;
      this.proc=null;
      this.finish(REPLIES.backend_down);
      if(reconnect) {
        try { this.start(); this.armIdle(); } catch { this.discard(); }
      }
    };
    proc.on('error',died);
    proc.on('exit',died);
    proc.stdin.on('error',()=>{if(this.proc===proc){this.discard();this.finish(REPLIES.backend_down);}});
  }
  discard() {
    this.clearIdle();
    // Forget the child so the next ask starts a fresh one. A child reads its
    // session once at start; anything repaired on disk since then is invisible
    // to it, and a turn that ended in an error keeps ending in that error.
    const proc = this.proc;
    this.proc = null;
    if (proc && proc.exitCode === null) { try { if(proc.pid) process.kill(-proc.pid,'SIGKILL'); else proc.kill('SIGKILL'); } catch { console.error('[qq] 无法停止任务，请检查子进程'); } }
  }
  finish(text) {
    if(this.pending){const p=this.pending;this.pending=null;clearTimeout(p.timer);p.resolve(text);} this.armIdle(); }
  command(payload) {
    // One non-turn RPC command (/new, /model): the child answers it itself and emits
    // no agent_settled, so the answer event is what ends the wait. `raw` tells the
    // line handler to hand the event back instead of formatting it as a turn.
    // A message that arrives just before the idle timer fires must cancel it: the
    // timer would otherwise kill the child in the middle of this turn.
    this.clearIdle();
    if (!this.proc || this.proc.exitCode!==null) this.start();
    return new Promise(resolve=>{
      const timer=setTimeout(()=>{ this.discard(); this.finish(null); }, 60000);
      this.pending={resolve,timer,text:[],errors:[],raw:true};
      this.proc.stdin.write(JSON.stringify({id:'qq',...payload})+'\n', err=>{
        if(err) this.finish(null);
      });
    });
  }
  async newSession() {
    // Pi's own /new is an interactive-mode command, so over RPC the switch has to be
    // requested from here. Replacing the child instead would resume the session it
    // was started with: the old conversation, not a new one.
    const event = await this.command({type:'new_session'});
    if(!event) return REPLIES.new_session_failed.replace('{error}', REPLIES.unknown_error);
    if(!event.success) return REPLIES.new_session_failed.replace('{error}', event.error||REPLIES.unknown_error);
    return event.data?.cancelled ? REPLIES.new_session_cancelled : REPLIES.new_session;
  }
  async modelSnapshot() {
    // Pi owns both answers, so the bridge never keeps a second list that could
    // disagree with it.
    const state = await this.command({type:'get_state'});
    if(!state || !state.success) return null;
    const listed = await this.command({type:'get_available_models'});
    if(!listed || !listed.success) return null;
    return {current: state.data?.model, models: listed.data?.models || []};
  }
  setModel(provider, id) { return this.command({type:'set_model', provider, modelId:id}); }
  ask(msg, text, images) {
    this.clearIdle();
    if (!this.proc || this.proc.exitCode!==null) this.start();
    return new Promise(resolve=>{
      const timer=setTimeout(()=>{ this.discard(); this.finish(REPLIES.turn_timeout); }, require(path.join(ROOT,'shared','turn-timeout.json')).timeout_ms);
      const p=this.pending={resolve,timer,text:[],errors:[],msg};
      const payload={id:'qq',type:'prompt',message:text};
      // Same shape as the Telegram bridge: an image reaches the model only when it
      // is sent as an `images` block, and only if the model declares image input.
      if (images && images.length) payload.images=images;
      this.proc.stdin.write(JSON.stringify(payload)+'\n', err=>{if(err && this.pending===p){this.discard();this.finish(REPLIES.backend_down);}});
    });
  }
}
// Pi's builtin commands (/session, /thinking, /name ...) are dispatched by the
// terminal, not by RPC: lib/builtin-command.js turns each one into the same job over
// RPC, or into a sentence saying the host terminal is needed.
const builtinAnswer = (state, route) => builtinCommand.answer({
  replies: REPLIES, route, call: payload => state.child.command(payload),
});
// One status implementation for both bridges, so the numbers and wording match.
async function systemStatus() {
  const {stdout} = await execFileAsync(paths.python, [path.join(ROOT, 'shared', 'status.py')]);
  return stdout.trim();
}
// Attachments are stored locally and referenced by path; Pi receives a text
// prompt because its RPC accepts images only.
const {pipeline} = require('node:stream/promises');
const {Transform} = require('node:stream');
const uploadsDir = paths.uploadsFor('qq');
// Two different caps, because they answer different questions.
//
// MAX_MEDIA_BYTES is what QQ lets through and what this host can store: a file the
// model only receives a path to can be large. SOLVER_IMAGE_BYTES is what can be put
// in front of the model as an image. The image is base64-encoded into a single RPC
// request, so a 5GB photo allocates about 6.7GB of string and takes the service
// down. The number lives in shared/media-prompts.json so both bridges and both
// languages read one value, and 20MB matches Telegram's download limit.
const MAX_MEDIA_BYTES = 5 * 1024 ** 3;
const SOLVER_IMAGE_BYTES = (MEDIA_PROMPTS.solver_image_mb || 20) * 1024 * 1024;
const MIN_FREE_BYTES = 2 * 1024 ** 3;

// A video becomes evenly spaced JPEG frames covering its whole duration, passed exactly like a photo. shared/video.py
// owns ffmpeg/ffprobe and the limits from media-prompts.json; when tools are
// missing or the file cannot be decoded this returns no frames and the bridge sends
// the path-only prompt instead. Frames live in a temporary directory that is removed
// before the model is asked, so nothing is left behind on a failed turn.
async function extractVideoFrames(videoPath) {
  let dir = null;
  try {
    fs.mkdirSync(uploadsDir, {recursive: true, mode: 0o700});
    dir = fs.mkdtempSync(path.join(uploadsDir, '.video-'));
    const settings = MEDIA_PROMPTS.video_frames || {};
    const frameLimit = Number(settings.max_frames) || 60;
    // No outer wall-clock timeout here: shared/video.py enforces a per-ffmpeg-call
    // safety timeout and samples the whole timeline, so a large frame count must
    // not be killed by the bridge before extraction finishes.
    const {stdout} = await execFileAsync(paths.python,
      [path.join(ROOT, 'shared', 'video.py'), videoPath, dir],
      {maxBuffer: 1024 * 1024});
    let result = {};
    try { result = JSON.parse(String(stdout || '').trim()); } catch {}
    if (!result.ok || !Array.isArray(result.frames) || !result.frames.length) {
      console.error('Video frames unavailable: ' + (result.reason || 'invalid_output'));
      return {images: [], info: null};
    }
    const root = path.resolve(dir) + path.sep;
    const images = [];
    let total = 0;
    for (const framePath of result.frames.slice(0, frameLimit)) {
      const resolved = path.resolve(String(framePath));
      if (!resolved.startsWith(root)) continue;
      let raw;
      try { raw = fs.readFileSync(resolved); } catch { continue; }
      if (!raw.length || raw.length > SOLVER_IMAGE_BYTES) continue;
      total += raw.length;
      // Keep the whole images block within one image's RPC budget instead of
      // multiplying the 20MB cap by the frame count.
      if (total > SOLVER_IMAGE_BYTES) break;
      images.push({type: 'image', data: raw.toString('base64'), mimeType: imageMime(raw)});
    }
    if (!images.length) return {images: [], info: null};
    return {
      images,
      info: {
        frames: images.length,
        duration: Number(result.duration) || 0,
        width: Number(result.width) || 0,
        height: Number(result.height) || 0,
      },
    };
  } catch (err) {
    console.error('Video frame extraction failed: ' + (err && err.code ? err.code : 'error'));
    return {images: [], info: null};
  } finally {
    if (dir) { try { fs.rmSync(dir, {recursive: true, force: true}); } catch {} }
  }
}
// An attachment is only downloaded after the user asks for it. Each chat keeps its
// own offers: one shared map let anybody in the whitelist download a file that was
// sent to somebody else.
const MEDIA_TTL_MS = 5 * 60_000;

function rememberMedia(state, att, msg, caption) {
  const token = crypto.randomBytes(4).toString('hex');
  const timer = setTimeout(() => state.pendingMedia.delete(token), MEDIA_TTL_MS);
  state.pendingMedia.set(token, {att, msg, caption: caption || '', timer});
  if (state.pendingMedia.size > 20) {
    const [oldToken, old] = state.pendingMedia.entries().next().value;
    clearTimeout(old.timer); state.pendingMedia.delete(oldToken);
  }
  return token;
}

function takeMedia(state, token) {
  const entry = state.pendingMedia.get(token);
  if (!entry) return null;
  state.pendingMedia.delete(token); clearTimeout(entry.timer);
  return entry;
}

function attachmentOf(d) {
  const list = d && d.attachments;
  return Array.isArray(list) && list[0] ? list[0] : null;
}

// QQ reports a MIME type for media (image/jpeg, video/mp4) and a bare tag for the
// rest (voice, file), so the kind has to come from the prefix, not equality.
function mediaKind(contentType) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.startsWith('image/') || ct === 'image') return 'image';
  if (ct.startsWith('video/') || ct === 'video') return 'video';
  if (ct.startsWith('audio/') || ct === 'voice' || ct === 'audio') return 'voice';
  return 'file';
}
const MEDIA_EXT = {image: '.jpg', video: '.mp4', voice: '.ogg', file: ''};

async function downloadTo(url, target, limitBytes) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw Error('invalid URL');
  const file = await fs.promises.open(target, 'wx', 0o600);
  let req, timer, response;
  try {
    response = await new Promise((resolve, reject) => {
      req = httpsClient.get(url, {timeout:60000}, resolve);
      req.on('error', error => { response?.destroy(error); reject(error); });
      timer = setTimeout(() => req.destroy(Error('timeout')), 60000);
    });
    if (response.statusCode !== 200) throw Error('download failed');
    const cap = new Transform({transform(chunk, encoding, done) {
      limitBytes -= chunk.length;
      if (limitBytes < 0) return done(Error('too large'));
      done(null, chunk);
    }});
    await pipeline(response, cap, file.createWriteStream());
  } catch (error) {
    response?.destroy();
    await fs.promises.unlink(target).catch(()=>console.error('[qq] 清理未完成附件失败'));
    throw error;
  } finally { clearTimeout(timer); await file.close(); }
}

// Free space is measured on the filesystem the file lands on. Uploads can sit on
// their own mount, and then the root disk's free space says nothing about whether
// this download fits. The directory itself may not exist yet, and then the answer
// comes from the nearest ancestor that does -- that is the filesystem it will be
// created on.
//
function freeBytes(dir) {
  for (let target = dir; ; target = path.dirname(target)) {
    try {
      const stat = fs.statfsSync(target);
      return stat.bavail * stat.bsize;
    } catch (err) {
      if (err.code !== 'ENOENT' || path.dirname(target) === target) return 0;
    }
  }
}

async function receiveAttachment(att) {
  // Serialize the budget check and stream across both bridges. Never block the gateway.
  let fd;
  try {
    fs.mkdirSync(uploadsDir, {recursive:true,mode:0o700});
    fd=fs.openSync(path.dirname(uploadsDir),fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    require('node:child_process').execFileSync('/usr/bin/flock',['-n','3'],{stdio:['ignore','ignore','pipe',fd]});
    return await receiveLocked(att);
  } catch {
    console.error('[qq] 无法锁定附件目录');
    return {reason:REPLIES.upload_busy};
  } finally { if(fd!==undefined) fs.closeSync(fd); }
}

async function receiveLocked(att) {
  const declared = Number(att.size || 0);
  if (declared > MAX_MEDIA_BYTES) return {reason: '文件太大，无法接收。'};
  const free = freeBytes(uploadsDir);
  const used = fs.readdirSync(uploadsDir).reduce((n, name) =>
    n + fs.lstatSync(path.join(uploadsDir, name)).size, 0);
  const budget = Math.min(MAX_MEDIA_BYTES, free - MIN_FREE_BYTES, 10 * 1024 ** 3 - used);
  if (!Number.isFinite(budget) || budget <= 0 || budget < declared) return {reason: REPLIES.disk_full};
  if (!att.url) return {reason: '拿不到这个文件，请重发一次。'};
  const kind = mediaKind(att.content_type);
  const ext = (att.filename && path.extname(att.filename)) || MEDIA_EXT[kind];
  const target = path.join(uploadsDir, crypto.randomUUID() + (/^\.[a-z0-9]{1,12}$/i.test(ext) ? ext : '.bin'));
  try {
    await downloadTo(att.url, target, budget);
    if (startup.config.worker) {
      const {gid} = startup.config.worker;
      if (!Number.isSafeInteger(gid) || gid <= 0 || gid >= 4294967295) throw Error('invalid worker gid');
      fs.chownSync(target, 0, gid);
      fs.chmodSync(target, 0o640);
    }
  } catch (err) {
    console.error('[qq] 附件下载失败，请检查网络和大小后重发');
    return {reason: '下载失败，可能是链接过期或文件太大，请重发一次。'};
  }
  return {path: target};
}

// "1 分钟后提醒我" is a scheduling request, not a task: route it to the bridge's
// own /schedule command so it works even when the model does not call it.
function scheduleFromText(text) {
  const m = SCHEDULE_HINT.exec(text);
  if (!m) return null;
  const amount = Number(m[1]);
  const unit = m[2].toLowerCase();
  const delays = unit === '秒' || unit === 's' ? amount + 's'
    : (unit === '小时' || unit === 'h') ? amount + 'h'
    : amount + 'm';
  const message = (m[3] || '').trim() || '时间到了';
  return '/schedule once ' + delays + ' ' + message;
}

async function groupModelCommand(text,section,child) {
  const [,id,arg,...extra]=text.split(/\s+/);
  if(!id || extra.length) return '用法：/groupmodel 群标识 [编号或服务商/模型或default]。发 /groups 查看群标识。';
  const target=inbox.binding(section,id);
  if(!target) return '未找到该群，请用 /groups 核对群标识。';
  if(arg==='default') return inbox.setModel(id,null);
  const event=await child.command({type:'get_available_models'});
  if(!event?.success) return REPLIES.backend_down;
  const models=event.data?.models;
  if(!models?.length) return REPLIES.model_empty;
  const prefix='/groupmodel '+id;
  if(!arg) return '群 '+id+'：'+(target.model ? modelCommand.label(target.model) : '跟随默认模型')+'\n'+modelCommand.listing(models)+'\n切换：'+prefix+' 编号；恢复默认：'+prefix+' default';
  const model=modelCommand.pick(models,arg);
  if(!model) return REPLIES.model_unknown.replace('/model',prefix);
  if(await modelCommand.unreachable(model.provider)) return modelCommand.fill(REPLIES.model_unreachable,{model:modelCommand.label(model)});
  return inbox.setModel(id,{provider:model.provider,id:model.id});
}

// Same directory inode as Telegram's flock; close releases on all exits.
function maintenanceLock() {
  let fd;
  try {
    fs.mkdirSync(paths.stateDir, {recursive:true, mode:0o700});
    fd = fs.openSync(paths.stateDir, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    require('node:child_process').execFileSync('/usr/bin/flock',['-n','3'],{stdio:['ignore','ignore','pipe',fd]});
    return fd;
  } catch {
    if (fd !== undefined) fs.closeSync(fd);
    return null;
  }
}

async function handleAttachment(d, state, att, msg, caption, handling, turn) {
  const received = await receiveAttachment(att);
  if (turn.cancelled) return;
  if (!received.path) return reply(d, received.reason);
  const images = [];
  let videoInfo = null;
  if (mediaKindOf(att.content_type) === 'image') {
    let size = 0;
    try { size = fs.statSync(received.path).size; } catch {}
    if (size > SOLVER_IMAGE_BYTES) return reply(d, mediaTooLargeReason());
    try {
      const raw = fs.readFileSync(received.path);
      images.push({type: 'image', data: raw.toString('base64'), mimeType: imageMime(raw)});
    } catch (err) {
      console.error('Image encode failed: ' + (err && err.code ? err.code : 'error'));
    }
  } else if (mediaKindOf(att.content_type) === 'video') {
    const extracted = await extractVideoFrames(received.path);
    images.push(...extracted.images);
    videoInfo = extracted.info;
    if (turn.cancelled) return;
  }
  try {
    if (turn.cancelled || !sameBot(loadStartupConfig())) return;
    const answer = await state.child.ask(d,
      mediaPrompt(att.content_type, received.path, caption, handling, videoInfo), images);
    if (!turn.cancelled) await reply(d, answer);
  } catch {
    if (!turn.cancelled) await reply(d, REPLIES.backend_down);
  }
}

async function handle(d, state) {
  if (!d || !d.id) return;
  if (state.id!==owner) return;
  // A busy flag belongs to the conversation: one account's turn must not refuse
  // another account's message.
  const taskBusy = () => state.busy;
  const text=(d.content||'').trim();
  const att = attachmentOf(d);
  if (!text && !att) return reply(d, MEDIA_PROMPTS.unsupported);
  // Text and attachment are not alternatives: QQ delivers a caption alongside the
  // media, and treating them as mutually exclusive dropped the image whenever the
  // user wrote anything. The caption is kept with the pending entry so it survives
  // the "处理 <token>" round trip.
  if (att) {
    const size = Number(att.size || 0);
    if (size > MAX_MEDIA_BYTES) return reply(d, '文件太大，无法接收。');
    if (!att.url) return reply(d, '拿不到这个文件，请重发一次。');
    // Small attachments are downloaded and analysed directly; only large files
    // wait for the user's y/n, so a normal chat image no longer needs approval.
    if (!needsConfirmation(size)) {
      return submitTurn(state, async turn => {
        if (!sameBot(loadStartupConfig())) return;
        await handleAttachment(d, state, att, d, text, null, turn);
      }, note => reply(d, note)).catch(()=>console.error('Attachment processing failed'));
    }
    const token = rememberMedia(state, att, d, text);
    return reply(d, confirmPrompt(att.content_type, size, token, text));
  }
  if (text === '/restart') {
    // Only the private owner reaches service management.
    const lock = maintenanceLock();
    if (lock === null) return reply(d, BUSY_TEXT);
    try {
      await reply(d, REPLIES.restarting);
      await execFileAsync('/usr/bin/systemctl', ['--no-block','restart','pi-qq.service']);
    } finally { fs.closeSync(lock); }
    return;
  }
  if (text.split(/\s+/)[0] === '/update') {
    // Updating without restarting is a no-op here: the bridge resolves its Pi
    // executable once at start, so the new files would sit unused until something
    // else restarted the service. The restart is the default; "keep" is for a turn
    // that must not be dropped. Acknowledged first, because the restart ends the
    // process. The update itself is `pi update` via shared/update.py, run as a
    // separate process so a bridge redeploy cannot leave two implementations.
    if (taskBusy()) return reply(d, BUSY_TEXT);
    const keep = /(^|\s)(keep|--keep|--no-restart)(\s|$)/.test(text);
    const lock = maintenanceLock();
    if (lock === null) return reply(d, BUSY_TEXT);
    state.busy = true;
    try {
      await reply(d, REPLIES.updating);
    } catch (err) {
      fs.closeSync(lock);
      state.busy = false;
      throw err;
    }
    (async () => {
      try {
        const {stdout} = await execFileAsync(paths.python,
          [path.join(ROOT, 'shared', 'update.py')], {timeout: 21 * 60 * 1000});
        // The helper reports a failed update on stdout, not by exiting non-zero: a
        // verdict is a message, and the bridge has to read it rather than crash.
        const verdict = JSON.parse(String(stdout).trim().split('\n').pop() || '{}');
        if (!verdict.ok) {
          const reason = verdict.killed ? '超时' : '失败';
          await reply(d, REPLIES.update_failed.replace('{reason}', reason)
            .replace('{seconds}', String(verdict.seconds || 0))
            .replace('{summary}', REPLIES.update_private));
          return;
        }
        await reply(d, REPLIES.updated.replace('{seconds}', String(verdict.seconds))
          .replace('{summary}', REPLIES.update_private));
        if (keep) { await reply(d, REPLIES.update_kept); return; }
        await reply(d, REPLIES.restarting);
        await execFileAsync('/usr/bin/systemctl', ['--no-block','restart','pi-qq.service']);
      } catch { await reply(d, REPLIES.update_failed.replace('{reason}', '失败')
          .replace('{seconds}', '0').replace('{summary}', REPLIES.unknown_error)).catch(()=>{}); }
      finally { fs.closeSync(lock); state.busy = false; }
    })();
    return;
  }
  if (text === '/new') {
    // A new conversation, same child and model. Refused mid-turn: switching would
    // throw away the answer the user is still waiting for.
    if (taskBusy()) return reply(d, BUSY_TEXT);
    state.busy=true;
    try { return await reply(d, await state.child.newSession()); }
    finally { state.busy=false; }
  }
  if (/^\/model(\s|$)/.test(text)) {
    // Pi's own /model is an interactive selector, so the list and the switch are
    // asked for over RPC. Refused mid-turn: the answer being waited for would land
    // under a different model.
    if (taskBusy()) return reply(d, BUSY_TEXT);
    state.busy=true;
    try {
      const argument = text.replace(/^\/model\s*/, '').trim();
      const snapshot = await state.child.modelSnapshot();
      if (!snapshot) return reply(d, REPLIES.backend_down);
      return reply(d, await modelCommand.answer({replies: REPLIES, snapshot, argument, setModel: (provider, id) => state.child.setModel(provider, id)}));
    } finally { state.busy=false; }
  }
  if (text === '/reload') {
    // Refresh only the Pi child: it reads its session once at start, so a repaired
    // or rotated session is invisible until it is replaced. The service, its
    // socket and the running-task state all survive, unlike /restart.
    // Known commands reach handle() without the busy check, so this guard lives
    // here: replacing a child mid-turn would discard the answer being waited for.
    if (taskBusy()) return reply(d, BUSY_TEXT);
    state.child.discard();
    state.child.start();
    return reply(d, REPLIES.reloaded);
  }
  if (text === '/start') return reply(d, REPLIES.connected);
  if (text === '/status') return reply(d, await systemStatus());
  try {
    const answer = await state.child.ask(d, text);
    if(!state.turn?.cancelled) await reply(d, answer);
  } catch {
    // The task outcome must always be visible; details stay out of the chat.
    await reply(d, REPLIES.backend_down).catch(()=>{});
  }
}
async function connect() {
  const auth=await getToken();
  const g=await http('https://api.bot.qq.com/gateway',{headers:{Authorization:'QQBot '+auth}});
  ws=new WebSocket(g.url);
  ws.addEventListener('message',ev=>{
    let p;try{p=JSON.parse(ev.data);}catch{return;}
    if(p.s!=null)seq=p.s;
    if(p.op===10){
      ws.send(JSON.stringify(session && seq!==null ? {op:6,d:{token:'QQBot '+auth,session_id:session,seq}} : {op:2,d:{token:'QQBot '+auth,intents:1<<25,shard:[0,1],properties:{$os:'linux',$browser:'pi-qq',$device:'pi-qq'}}}));
      heartbeat=setInterval(()=>{if(ws.readyState!==WebSocket.OPEN)return;if(!ack){ws.close();return;}ack=false;ws.send(JSON.stringify({op:1,d:seq}));},p.d.heartbeat_interval);
    } else if(p.op===11) ack=true;
    else if(p.op===7) ws.close();
    else if(p.op===9){session=null;seq=null;ws.close();}
    else if(p.t==='READY'){session=p.d.session_id;console.log('QQ gateway ready');}
    else if(p.t==='RESUMED') console.log('QQ gateway resumed');
    else if(['C2C_MESSAGE_CREATE','GROUP_AT_MESSAGE_CREATE'].includes(p.t) && !process.argv?.includes('--probe')) {
      const d=p.d, group=p.t==='GROUP_AT_MESSAGE_CREATE';
      if(!d || !d.id || (!group && (d.group_openid || d.author?.user_openid!==owner))) return;
      if(group && !validGroupEvent(d)) return;
      const text=typeof d.content==='string'?d.content.trim():'', word=text.toLowerCase();
      const stopCommand=['停止','取消','/stop'].includes(text);
      // Never send a setup message to Pi, even if the old bridge is still running.
      if(text.startsWith('绑定QQ ')) return;
      const applying=group && text==='申请绑定' && !d.attachments?.length;
      let live;
      try {
        live=loadStartupConfig();
        if(!sameBot(live) || (group && !applying && !boundGroup(live.config,d,appId,owner))) return;
      } catch { console.error('[qq] 无法复核授权，已拒绝请求'); return; }
      const chat=group ? JSON.stringify([appId,owner,d.group_openid,d.author.member_openid]) : owner;
      const key=JSON.stringify([chat,d.id]);
      if (seen.has(key)) return;
      seen.set(key, Date.now()); if (seen.size > 1000) seen.delete(seen.keys().next().value);
      const management=applying ? inbox.request(d.group_openid,live.config) : !group && inbox.command(text,live.config);
      if(management) return reply(d,management).catch(()=>console.error('[qq] 群管理回复失败，请用 /groups 核实结果'));
      if(applying) return;
      const scheduleCommand=text.length<=4096?scheduleFromText(text):null;
      if(group && (!text || d.attachments?.length || (text.startsWith('/') && !stopCommand) || scheduleCommand)) {
        return reply(d,'群内仅支持提问和申请绑定，管理命令请由管理员私聊发送。').catch(()=>console.error('[qq] 群提示发送失败，请检查群消息权限'));
      }
      // At capacity, existing conversations must still accept a stop or follow-up.
      const activeGroups=states.all().filter(s=>s.id!==owner && s.busy);
      if(group && activeGroups.length>=states.max-1 && !activeGroups.some(s=>s.id===chat)) {
        return reply(d,BUSY_TEXT).catch(()=>console.error('[qq] 群忙碌提示发送失败'));
      }
      const state=states.get(chat);
      if(!d.attachments?.length && stopCommand) {
        const result=conversation.stop(state,()=>{
          if(state.child.pending && !state.child.pending.raw) {
            state.child.discard();
            state.child.finish(null);
          }
        });
        return reply(d,result).catch(()=>console.error('Stop reply failed'));
      }
      const submit=run=>submitTurn(state,run,note=>reply(d,note))
        .catch(()=>console.error('Queue reply failed'));
      if(group) {
        return submit(async turn=>{
          const current=loadStartupConfig();
          if(!sameBot(current) || !boundGroup(current.config,d,appId,owner)) return;
          const selected=JSON.stringify(inbox.binding(current.config,d.group_openid).model);
          if(state.child.groupModel!==selected) {
            state.child.discard();
            state.child.groupModel=selected;
          }
          const answer=await state.child.ask(d,text).catch(()=>REPLIES.backend_down);
          if(!turn.cancelled && boundGroup(loadStartupConfig().config,d,appId,owner)) await reply(d,answer);
        });
      }
      if(text.split(/\s+/)[0]==='/groupmodel') {
        if(state.busy || state.child.pending) return reply(d,BUSY_TEXT).catch(()=>console.error('[qq] 忙碌提示发送失败'));
        state.busy=true;
        groupModelCommand(text,live.config,state.child).catch(()=>{console.error('[qq] 群模型查询失败，请检查 Pi 连接');return REPLIES.backend_down;})
          .then(answer=>reply(d,answer)).catch(()=>console.error('[qq] 群模型回复失败，请重新查询'))
          .finally(()=>{state.busy=false;});
        return;
      }
      const confirmation=parseConfirmation(text);
      const declineMedia = liveMediaCodes(state).length > 0 && isDecline(word);
      const confirmMedia = liveMediaCodes(state).length > 0 && !!confirmation;
      if (declineMedia) {
        // Declining has to *remove* the offers. Replying "已忽略" while the entries
        // stayed in pendingMedia meant the same file could still be downloaded with a
        // later bare "处理" -- a decision that does not take effect is worse than no
        // decision. Every offer goes, because "否" answers the question being asked.
        for (const code of liveMediaCodes(state)) takeMedia(state, code);
        reply(d, REPLIES.declined).catch(()=>console.error('Media reply failed'));
        return;
      } else if (confirmMedia) {
        // No code means "the file I just sent"; several waiting makes that ambiguous,
        // and guessing would download the wrong one.
        const code = liveMediaCode(state, confirmation.code);
        if (code === AMBIGUOUS) {
          const labels = liveMediaLabels(state);
          reply(d, MEDIA_PROMPTS.ambiguous
            .split('{count}').join(String(labels.length))
            .split('{listed}').join(labels.map((label, i) => (i + 1) + '. ' + label).join('、')))
            .catch(()=>console.error('Media reply failed'));
          return;
        }
        if (state.busy) {
          reply(d, BUSY_TEXT).catch(()=>console.error('Busy reply failed'));
          return;
        }
        const entry = code ? takeMedia(state, code) : null;
        if (!entry) {
          reply(d, confirmation.code === null ? REPLIES.no_pending_media
            : REPLIES.stale_media).catch(()=>console.error('Media reply failed'));
          return;
        }
        return submit(async turn => {
          await handleAttachment(d, state, entry.att, entry.msg, entry.caption,
            confirmation.handling, turn);
        });
      } else if (confirmation || isDecline(word) || text === '忽略') {
        reply(d, REPLIES.no_pending_media).catch(()=>console.error('Media reply failed'));
      } else if (scheduleCommand) {
        // A short natural-language reminder is answered by the bridge itself, so it
        // does not depend on the model choosing to call /schedule.
        if (state.busy) { reply(d, BUSY_TEXT).catch(()=>console.error('Busy reply failed')); return; }
        state.busy = true;
        handle({...d, content: scheduleCommand}, state)
          .catch(()=>console.error('Schedule request failed'))
          .finally(()=>{ state.busy = false; });
      } else if (text.split(/\s+/)[0] === '/help') {
        // Built-ins are answered before the unknown-command check, in the order the
        // Telegram bridge uses, so one message gets one answer on either platform.
        reply(d, HELP_TEXT).catch(()=>console.error('Command reply failed'));
      } else if (builtinCommand.route(text) && !KNOWN_COMMANDS.includes(text.split(/\s+/)[0])) {
        // Pi's builtin commands have the same order as /help: answered here rather
        // than reaching the model as a task. The three the bridge implements itself
        // (/new, /model, /reload) keep that path below. Those that need the child wait their
        // turn like /model -- one command per child at a time, or the two answers
        // read each other's lines.
        (async () => {
          const route = builtinCommand.route(text);
          if (route.action && state.busy) { await reply(d, BUSY_TEXT); return; }
          if (route.action) state.busy = true;
          try { await reply(d, await builtinAnswer(state, route)); }
          catch { console.error('Builtin command reply failed'); }
          finally { if (route.action) state.busy = false; }
        })();
      } else if (isCommand(text) && !KNOWN_COMMANDS.includes(text.split(/\s+/)[0])) {
        // Unknown slash commands are answered locally; they never reach Pi.
        reply(d, REPLIES.unknown_command).catch(()=>console.error('Command reply failed'));
      } else if (KNOWN_COMMANDS.includes(text.split(/\s+/)[0])) {
        // Commands handled locally remain available; commands sent to Pi need the
        // same exclusive task slot as ordinary messages.
        if (['/start', '/status', '/reload', '/new', '/model', '/update', '/restart'].includes(text.split(/\s+/)[0])) {
          handle(d, state).catch(()=>console.error('Message processing failed'));
        } else if (state.busy) {
          reply(d, BUSY_TEXT).catch(()=>console.error('Busy reply failed'));
        } else {
          state.busy = true;
          handle(d, state).catch(()=>console.error('Message processing failed')).finally(()=>{ state.busy = false; });
        }
      } else if (!text || d.attachments?.length) {
        return handle(d,state).catch(()=>console.error('Attachment offer failed'));
      } else {
        return submit(()=>{
          if(sameBot(loadStartupConfig())) return handle(d,state);
        });
      }
    }
  });
  ws.addEventListener('error',()=>console.error('Gateway connection error'));
  // The close frame is the only place that says why the socket ended: 1000/1012 is
  // the server rotating the connection, 1006 is a drop with no frame at all. A bare
  // "Gateway closed" left an operator unable to tell the two apart.
  ws.addEventListener('close',e=>{
    clearInterval(heartbeat); ack=true;
    console.error(`Gateway closed: code=${e.code} wasClean=${e.wasClean} reason=${String(e.reason||'').slice(0,80)}`);
    // QQ documents these codes as invalidating resume; the next Hello must identify.
    if (e.code === 4006 || e.code === 4007 || (e.code >= 4900 && e.code <= 4913)) { session=null; seq=null; }
    if ([4001, 4002, 4010, 4011, 4012, 4013, 4014, 4914, 4915].includes(e.code)) {
      console.error('QQ 网关拒绝连接，请检查机器人配置和平台状态后重启服务。');
      return;
    }
    scheduleConnect(0);
  });
}
// Startup and reconnect failures are retried with bounded backoff: a transient
// network error must not leave the bot offline until systemd notices.
const RECONNECT_DELAYS = [1, 2, 5, 15, 30];
let retrying = null;
function scheduleConnect(attempt = 0) {
  if (retrying) return;
  const delay = RECONNECT_DELAYS[Math.min(attempt, RECONNECT_DELAYS.length - 1)] * 1000;
  retrying = setTimeout(async () => {
    retrying = null;
    try { await connect(); }
    catch { console.error('Gateway connection failed'); scheduleConnect(attempt + 1); }
  }, delay);
}
if (typeof module !== 'undefined' && require.main === module && process.argv.includes('--notify')) {
  Promise.resolve().then(()=>{
    const {text,chat,bot}=JSON.parse(fs.readFileSync(path.join(process.env.CREDENTIALS_DIRECTORY,'reminder'),'utf8'));
    if(bot!==appId || typeof text!=='string' || chat!==owner) throw Error('invalid recipient');
    return notifyActive(text,chat);
  })
    .then(()=>process.exit(0))
    .catch(()=>{ console.error('[qq] 无法发送提醒，请核对收件人并重新创建'); process.exit(1); });
} else {
  connect().catch(()=>{ console.error('Startup failed'); scheduleConnect(0); });
}
