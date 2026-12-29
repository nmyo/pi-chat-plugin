'use strict';
// Weixin media: inbound items are encrypted on the CDN, outbound files are
// encrypted and uploaded before sending a file_item. The rest of the bridge only
// deals in local paths, so the protocol and crypto stay here.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {pipeline} = require('node:stream/promises');
const {Transform} = require('node:stream');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const execFileAsync = promisify(execFile);

const ROOT = path.join(__dirname, '..');
const REPLIES = require('../shared/replies.json');
const MEDIA_PROMPTS = require('../shared/media-prompts.json');
const CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c';
const CDN_HOSTS = new Set([
  'novac2c.cdn.weixin.qq.com',
  'ilinkai.weixin.qq.com',
  'wx.qlogo.cn',
  'thirdwx.qlogo.cn',
  'res.wx.qq.com',
  'mmbiz.qpic.cn',
  'mmbiz.qlogo.cn',
]);
const TYPE_KIND = {2: 'image', 3: 'audio', 4: 'file', 5: 'video'};
const MAX_MEDIA_BYTES = 5 * 1024 ** 3;
const MIN_FREE_BYTES = 2 * 1024 ** 3;
const MAX_TOTAL_BYTES = 10 * 1024 ** 3;
const SOLVER_IMAGE_BYTES = (MEDIA_PROMPTS.solver_image_mb || 20) * 1024 * 1024;
const CONFIRM_OVER_MB = Number(MEDIA_PROMPTS.confirm_over_mb || 10);

function mediaKindOfType(type) { return TYPE_KIND[type] || null; }

function attachmentOfItem(item) {
  if (!item || typeof item !== 'object') return null;
  const kind = mediaKindOfType(item.type);
  if (!kind) return null;
  if (kind === 'image') {
    const i = item.image_item || {}, media = i.media || {};
    return {kind, media, aesKey: i.aeskey || media.aes_key || '',
      filename: '', size: Number(i.mid_size || i.len || 0) || 0};
  }
  if (kind === 'audio') {
    const v = item.voice_item || {}, media = v.media || {};
    return {kind, media, aesKey: media.aes_key || '', filename: '', size: Number(v.len || v.length || 0) || 0};
  }
  if (kind === 'file') {
    const f = item.file_item || {}, media = f.media || {};
    return {kind, media, aesKey: media.aes_key || '',
      filename: typeof f.file_name === 'string' ? f.file_name : '',
      size: Number(f.len || media.len || 0) || 0};
  }
  const v = item.video_item || {}, media = v.media || {};
  return {kind, media, aesKey: media.aes_key || '', filename: '',
    size: Number(v.video_size || v.len || 0) || 0,
    duration: Number(v.play_length || 0) || 0};
}

function parseAesKey(value) {
  if (Buffer.isBuffer(value)) {
    if (value.length === 16) return value;
    if (value.length === 32 && /^[0-9a-f]{32}$/i.test(value.toString('latin1'))) return Buffer.from(value.toString('latin1'), 'hex');
    throw Error('微信媒体密钥长度无效');
  }
  const raw = String(value || '').trim();
  if (/^[0-9a-f]{32}$/i.test(raw)) return Buffer.from(raw, 'hex');
  const decoded = Buffer.from(raw, 'base64');
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32 && /^[0-9a-f]{32}$/i.test(decoded.toString('latin1'))) {
    return Buffer.from(decoded.toString('latin1'), 'hex');
  }
  throw Error('微信媒体密钥格式无效');
}

function trustedCdnUrl(value) {
  let url;
  try { url = new URL(String(value)); } catch { throw Error('微信媒体地址无效'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !CDN_HOSTS.has(url.hostname.toLowerCase())) throw Error('微信媒体地址不可信');
  return url.href;
}

function downloadUrl(att) {
  const media = att?.media || {};
  const param = typeof media.encrypt_query_param === 'string' ? media.encrypt_query_param.trim() : '';
  if (param) return trustedCdnUrl(CDN_BASE + '/download?encrypted_query_param=' + encodeURIComponent(param));
  const full = typeof media.full_url === 'string' ? media.full_url.trim() : '';
  if (full) return trustedCdnUrl(full);
  throw Error('微信媒体缺少下载参数');
}

function mediaExt(att) {
  if (att.kind === 'image') return '.jpg';
  if (att.kind === 'audio') return '.silk';
  if (att.kind === 'video') return '.mp4';
  const ext = att.filename ? path.extname(att.filename) : '';
  return /^\.[A-Za-z0-9]{1,12}$/.test(ext) ? ext.toLowerCase() : '.bin';
}
function safeFilename(name) {
  let base = path.basename(String(name || '')).replace(/[\x00-\x1f\x7f/\\]/g, '_').trim();
  if (!base || base === '.' || base === '..') base = 'file.bin';
  if (base.length > 180) {
    const ext = path.extname(base).slice(0, 16);
    base = base.slice(0, 180 - ext.length) + ext;
  }
  return base;
}

function imageMime(raw) {
  const head = raw.subarray(0, 12);
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head.subarray(0, 6).toString('latin1') === 'GIF87a' || head.subarray(0, 6).toString('latin1') === 'GIF89a') return 'image/gif';
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && raw.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (head[0] === 0x42 && head[1] === 0x4d) return 'image/bmp';
  return 'image/jpeg';
}

function mediaKindOf(kind) {
  const ct = String(kind || '').toLowerCase();
  if (MEDIA_PROMPTS.kinds[ct]) return ct;
  if (ct.startsWith('image/')) return 'image';
  if (ct.startsWith('video/')) return 'video';
  if (ct.startsWith('audio/')) return 'audio';
  return 'file';
}
function mediaLabel(kind) { return MEDIA_PROMPTS.kinds[mediaKindOf(kind)].label; }
const mediaTooLargeReason = () => MEDIA_PROMPTS.solver_too_large
  .replace('{mb}', String(MEDIA_PROMPTS.solver_image_mb || 20));

function mediaPrompt(kind, filePath, caption, handling, frames) {
  const k = mediaKindOf(kind);
  let body = MEDIA_PROMPTS.kinds[k].body;
  let text;
  if (k === 'video' && frames && Number(frames.frames) > 0) {
    body = MEDIA_PROMPTS.kinds.video.frames_body || body;
    text = body.split('{path}').join(filePath).split('{frames}').join(String(Number(frames.frames) || 0))
      .split('{duration}').join((Number(frames.duration) || 0).toFixed(1))
      .split('{width}').join(String(Number(frames.width) || 0))
      .split('{height}').join(String(Number(frames.height) || 0));
  } else {
    text = body.split('{path}').join(filePath);
  }
  const c = String(caption || '').trim();
  if (c) text += '\n' + MEDIA_PROMPTS.caption_label + c;
  const h = String(handling || '').trim();
  if (h) text += '\n' + MEDIA_PROMPTS.handling_label + h;
  return text;
}

const needsConfirmation = size => Number(size || 0) > CONFIRM_OVER_MB * 1024 * 1024;
const confirmPrompt = (kind, size, context) => MEDIA_PROMPTS.confirm
  .split('{label}').join(mediaLabel(kind))
  .split('{mb}').join(((Number(size) || 0) / 1048576).toFixed(1))
  .split('{context}').join(context ? '\n' + context : '');
const parseConfirmation = text => {
  const m = /^\s*(?:处理|處理|同意|yes|y|是)(?=[\s:：,，]|$)\s*[:：,，]?\s*(?:([0-9a-fA-F]{8}|[0-9]{1,2})\s*)?(?:[，,。.、:：\-—]\s*)?([\s\S]*)$/i.exec(String(text || ''));
  if (!m) return null;
  let code = m[1] ? m[1].toLowerCase() : null;
  if (code !== null && code.length < 8) code = '#' + code;
  return {code, handling: m[2].trim()};
};
const isDecline = text => MEDIA_PROMPTS.decline_words.includes(String(text || '').trim().toLowerCase());
const AMBIGUOUS = Symbol('ambiguous');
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
const liveMediaCodes = chat => [...(chat.pendingMedia?.keys() || [])];
const liveMediaCode = (chat, selector) => selectPending(selector, liveMediaCodes(chat));
const liveMediaLabels = chat => liveMediaCodes(chat)
  .map(code => MEDIA_PROMPTS.kinds[mediaKindOf(chat.pendingMedia.get(code).att.kind)].label);
const ambiguousPrompt = labels => MEDIA_PROMPTS.ambiguous
  .split('{count}').join(String(labels.length))
  .split('{listed}').join(labels.map((label, index) => (index + 1) + '. ' + label).join('、'));
const MEDIA_TTL_MS = 5 * 60_000;
function rememberMedia(chat, att, msg, caption) {
  if (!chat.pendingMedia) chat.pendingMedia = new Map();
  const token = crypto.randomBytes(4).toString('hex');
  const timer = setTimeout(() => chat.pendingMedia.delete(token), MEDIA_TTL_MS);
  timer.unref?.();
  chat.pendingMedia.set(token, {att, msg, caption: caption || '', timer});
  if (chat.pendingMedia.size > 20) {
    const [oldToken, old] = chat.pendingMedia.entries().next().value;
    clearTimeout(old.timer); chat.pendingMedia.delete(oldToken);
  }
  return token;
}
function takeMedia(chat, token) {
  const entry = chat.pendingMedia?.get(token);
  if (!entry) return null;
  chat.pendingMedia.delete(token); clearTimeout(entry.timer);
  return entry;
}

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

async function downloadTo(url, target, limitBytes, key, signal) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.hostname === '') throw Error('invalid URL');
  const timeout = AbortSignal.timeout(10 * 60_000);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  try {
    response = await fetch(url, {redirect: 'error', signal: active});
    if (!response.ok || !response.body) throw Error('download failed');
    const cap = new Transform({transform(chunk, encoding, done) {
      limitBytes -= chunk.length;
      if (limitBytes < 0) return done(Error('too large'));
      done(null, chunk);
    }});
    const out = fs.createWriteStream(target, {flags: 'wx', mode: 0o600});
    if (key) {
      const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
      await pipeline(response.body, cap, decipher, out);
    } else {
      await pipeline(response.body, cap, out);
    }
  } catch (error) {
    try { response?.body?.cancel?.(); } catch {}
    await fs.promises.unlink(target).catch(() => {});
    throw error;
  }
}

function ensureUploadsDir(uploadsDir) {
  const parent = path.dirname(uploadsDir);
  fs.mkdirSync(parent, {recursive: true, mode: 0o711});
  const parentSt = fs.lstatSync(parent);
  if (!parentSt.isDirectory() || parentSt.isSymbolicLink() || fs.realpathSync(parent) !== parent) throw Error('上传目录上级无效');
  if ((parentSt.mode & 0o011) !== 0o011) fs.chmodSync(parent, parentSt.mode | 0o011);
  fs.mkdirSync(uploadsDir, {recursive: true, mode: 0o750});
  const st = fs.lstatSync(uploadsDir);
  if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(uploadsDir) !== uploadsDir) throw Error('上传目录无效');
  return uploadsDir;
}

async function receiveLocked(att, {uploadsDir, gid, signal}) {
  const declared = Number(att.size || 0);
  if (declared > MAX_MEDIA_BYTES) return {reason: '文件太大，无法接收。'};
  const free = freeBytes(uploadsDir);
  const used = fs.readdirSync(uploadsDir).reduce((n, name) => {
    try { return n + fs.lstatSync(path.join(uploadsDir, name)).size; } catch { return n; }
  }, 0);
  const budget = Math.min(MAX_MEDIA_BYTES, free - MIN_FREE_BYTES, MAX_TOTAL_BYTES - used);
  if (!Number.isFinite(budget) || budget <= 0 || budget < declared) return {reason: REPLIES.disk_full};
  let url, key;
  try {
    url = downloadUrl(att);
    key = att.aesKey ? parseAesKey(att.aesKey) : null;
  } catch {
    return {reason: '拿不到这个文件，请重发一次。'};
  }
  const target = path.join(uploadsDir, crypto.randomUUID() + mediaExt(att));
  try {
    await downloadTo(url, target, budget, key, signal);
    if (gid) {
      if (!Number.isSafeInteger(gid) || gid <= 0 || gid >= 4294967295) throw Error('invalid worker gid');
      if (process.getuid?.() === 0) fs.chownSync(target, 0, gid);
      fs.chmodSync(target, 0o640);
    } else {
      fs.chmodSync(target, 0o600);
    }
  } catch (error) {
    console.error('[weixin] 附件下载失败：' + (error?.message === 'too large' ? '文件太大' : '网络或文件不可用'));
    return {reason: '下载失败，可能是链接过期或文件太大，请重发一次。'};
  }
  return {path: target};
}

async function receiveWeixinMedia(att, {uploadsDir, gid, signal} = {}) {
  let fd;
  try {
    ensureUploadsDir(uploadsDir);
    const parent = path.dirname(uploadsDir);
    fd = fs.openSync(parent, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    require('node:child_process').execFileSync('/usr/bin/flock', ['-n', '3'], {stdio: ['ignore', 'ignore', 'pipe', fd]});
    return await receiveLocked(att, {uploadsDir, gid, signal});
  } catch {
    console.error('[weixin] 无法锁定附件目录');
    return {reason: REPLIES.upload_busy};
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

async function extractVideoFrames(videoPath, {uploadsDir, python}) {
  let dir = null;
  try {
    fs.mkdirSync(uploadsDir, {recursive: true, mode: 0o750});
    dir = fs.mkdtempSync(path.join(uploadsDir, '.video-'));
    const settings = MEDIA_PROMPTS.video_frames || {};
    const frameLimit = Number(settings.max_frames) || 60;
    const {stdout} = await execFileAsync(python,
      [path.join(ROOT, 'shared', 'video.py'), videoPath, dir], {maxBuffer: 1024 * 1024});
    let result = {};
    try { result = JSON.parse(String(stdout || '').trim()); } catch {}
    if (!result.ok || !Array.isArray(result.frames) || !result.frames.length) {
      console.error('[weixin] Video frames unavailable: ' + (result.reason || 'invalid_output'));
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
      if (total > SOLVER_IMAGE_BYTES) break;
      images.push({type: 'image', data: raw.toString('base64'), mimeType: imageMime(raw)});
    }
    if (!images.length) return {images: [], info: null};
    return {images, info: {
      frames: images.length,
      duration: Number(result.duration) || 0,
      width: Number(result.width) || 0,
      height: Number(result.height) || 0,
    }};
  } catch (err) {
    console.error('[weixin] Video frame extraction failed: ' + (err && err.code ? err.code : 'error'));
    return {images: [], info: null};
  } finally {
    if (dir) { try { fs.rmSync(dir, {recursive: true, force: true}); } catch {} }
  }
}

async function analyzeWeixinMedia(att, filePath, {uploadsDir, python} = {}) {
  if (att.kind === 'image') {
    let size = 0;
    try { size = fs.statSync(filePath).size; } catch {}
    if (size > SOLVER_IMAGE_BYTES) return {tooLarge: true, reason: mediaTooLargeReason(), images: [], videoInfo: null};
    try {
      const raw = fs.readFileSync(filePath);
      return {images: [{type: 'image', data: raw.toString('base64'), mimeType: imageMime(raw)}], videoInfo: null};
    } catch {
      console.error('[weixin] Image encode failed');
      return {images: [], videoInfo: null};
    }
  }
  if (att.kind === 'video') {
    const extracted = await extractVideoFrames(filePath, {uploadsDir, python});
    return {images: extracted.images, videoInfo: extracted.info};
  }
  return {images: [], videoInfo: null};
}

// Outbound: encrypt the file into a temporary file (so large videos are not held
// in memory), ask iLink for an upload slot, POST it to the CDN and build a file_item.
const MAX_SEND_BYTES = 2 * 1024 ** 3;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.webm']);
// getUploadUrl infers the CDN pipeline from this even when the message itself is
// sent as a file_item: images must use 1 (and videos 2) or the client rejects the
// downloaded picture as expired/corrupt. Measured against live WeChat accounts.
function uploadMediaType(filename) {
  const name = String(filename || '').toLowerCase();
  const dot = name.lastIndexOf('.');
  const ext = dot === -1 ? '' : name.slice(dot);
  if (IMAGE_EXTENSIONS.has(ext)) return 1;
  if (VIDEO_EXTENSIONS.has(ext)) return 2;
  if (ext === '.silk') return 4;
  return 3;
}
function paddedSize(size) { return (Math.floor(size / 16) + 1) * 16; }
async function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('md5');
    fs.createReadStream(filePath).on('error', reject).on('data', c => h.update(c)).on('end', () => resolve(h.digest('hex')));
  });
}

async function probeVideoDuration(filePath) {
  try {
    const {stdout} = await execFileAsync(process.env.PI_FFPROBE || 'ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', filePath,
    ], {timeout: 5000, maxBuffer: 64 * 1024});
    const seconds = Number(String(stdout || '').trim().split(/\s+/)[0]);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  } catch {
    return 0;
  }
}

async function inspectOutboundFile(filePath, agentDir) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw Error('文件路径必须是绝对路径');
  const real = fs.realpathSync(filePath);
  if (real !== filePath) throw Error('请发送规范的真实文件路径');
  const st = fs.lstatSync(real);
  if (!st.isFile() || st.isSymbolicLink()) throw Error('只能发送普通文件');
  if (st.size > MAX_SEND_BYTES) throw Error('文件太大，无法通过微信发送');
  // The worker already verified it can read this file; never let a caller turn the
  // root bridge into a reader for the protected credential files.
  const protectedRoot = agentDir ? path.resolve(agentDir) : '';
  if (protectedRoot && (real === protectedRoot || real.startsWith(protectedRoot + path.sep)) &&
      /(?:^|\/)(?:auth\.json|models\.json|models-store\.json|chat-bridge)(?:\/|$)/.test(real)) {
    throw Error('不能发送受保护的文件');
  }
  return {real, size: st.size, filename: safeFilename(path.basename(real))};
}

async function uploadWeixinFile({api, account, filePath, agentDir, signal}) {
  const info = await inspectOutboundFile(filePath, agentDir);
  if (typeof api.getUploadUrl !== 'function') throw Error('微信接口缺少上传能力');
  const key = crypto.randomBytes(16);
  const filekey = crypto.randomBytes(16).toString('hex');
  const rawfilemd5 = await hashFile(info.real);
  const mediaType = uploadMediaType(info.filename);
  const duration = mediaType === 2 ? await probeVideoDuration(info.real) : 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-wx-send-'));
  const cipherPath = path.join(dir, 'cipher');
  try {
    const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
    await pipeline(fs.createReadStream(info.real), cipher, fs.createWriteStream(cipherPath, {flags: 'wx', mode: 0o600}));
    const cipherSize = fs.statSync(cipherPath).size;
    const upload = await api.getUploadUrl(account, {
      to: account.owner, mediaType, filekey, rawsize: info.size, rawfilemd5,
      filesize: paddedSize(info.size), aeskeyHex: key.toString('hex'), signal,
    });
    const uploadParam = typeof upload?.upload_param === 'string' ? upload.upload_param : '';
    const uploadFull = typeof upload?.upload_full_url === 'string' ? upload.upload_full_url : '';
    let uploadUrl;
    if (uploadFull) {
      uploadUrl = trustedCdnUrl(uploadFull);
    } else if (uploadParam) {
      uploadUrl = trustedCdnUrl(CDN_BASE + '/upload?encrypted_query_param=' + encodeURIComponent(uploadParam) + '&filekey=' + encodeURIComponent(filekey));
    } else {
      throw Error('微信上传接口没有返回地址');
    }
    const timeout = AbortSignal.timeout(10 * 60_000);
    const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(uploadUrl, {
      method: 'POST', redirect: 'error', duplex: 'half',
      headers: {'Content-Type': 'application/octet-stream', 'Content-Length': String(cipherSize)},
      body: fs.createReadStream(cipherPath), signal: active,
    });
    if (response.status !== 200) throw Error('CDN upload HTTP ' + response.status);
    const encryptedQueryParam = response.headers.get('x-encrypted-param') || uploadParam;
    if (!encryptedQueryParam) throw Error('CDN upload missing parameter');
    return {
      encryptedQueryParam,
      aesKeyForApi: Buffer.from(key.toString('hex'), 'utf8').toString('base64'),
      ciphertextSize: cipherSize,
      plaintextSize: info.size,
      plaintextMd5: rawfilemd5,
      mediaType,
      duration,
      filename: info.filename,
    };
  } finally {
    try { fs.rmSync(dir, {recursive: true, force: true}); } catch {}
  }
}

function buildMediaItem({filename, encryptedQueryParam, aesKeyForApi, ciphertextSize, plaintextSize, plaintextMd5, mediaType, duration}) {
  const name = safeFilename(filename);
  const media = {encrypt_query_param: encryptedQueryParam, aes_key: aesKeyForApi, encrypt_type: 1};
  const isVideo = mediaType === 2 || VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase());
  if (isVideo) {
    const video = {media, video_size: ciphertextSize};
    if (plaintextMd5) video.video_md5 = plaintextMd5;
    if (Number(duration) > 0) video.play_length = Math.max(1, Math.round(Number(duration)));
    return {type: 5, video_item: video};
  }
  return {
    type: 4,
    file_item: {
      media,
      file_name: name,
      len: String(plaintextSize),
    },
  };
}
const buildFileItem = buildMediaItem;

module.exports = {
  CDN_BASE, MEDIA_PROMPTS, MEDIA_TTL_MS, MAX_MEDIA_BYTES,
  mediaKindOfType, attachmentOfItem, parseAesKey, trustedCdnUrl, downloadUrl,
  mediaExt, safeFilename, imageMime, mediaKindOf, mediaLabel, mediaPrompt,
  mediaTooLargeReason, needsConfirmation, confirmPrompt, parseConfirmation,
  isDecline, AMBIGUOUS, selectPending, liveMediaCodes, liveMediaCode,
  liveMediaLabels, ambiguousPrompt, rememberMedia, takeMedia,
  receiveWeixinMedia, analyzeWeixinMedia, extractVideoFrames,
  uploadWeixinFile, uploadMediaType, buildFileItem, buildMediaItem, inspectOutboundFile,
};
