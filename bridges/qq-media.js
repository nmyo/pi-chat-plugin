'use strict';
// QQ Bot v2 outbound media: validate the local file, hash it, use the official
// chunked upload flow (upload_prepare -> PUT parts -> upload_part_finish -> files
// merge), then hand the returned file_info to the bridge's msg_type=7 sender.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');

const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
const DEFAULT_BLOCK_SIZE = 5 * 1024 * 1024;
const MD5_10M_BYTES = 10002432;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const VIDEO_EXTENSIONS = new Set(['.mp4']);
const AUDIO_EXTENSIONS = new Set(['.silk', '.mp3', '.wav', '.ogg']);

function qqMediaFileType(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return 1;
  if (VIDEO_EXTENSIONS.has(ext)) return 2;
  if (AUDIO_EXTENSIONS.has(ext)) return 3;
  return 4;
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

function inspectOutboundFile(filePath, agentDir) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw Error('文件路径必须是绝对路径');
  const real = fs.realpathSync(filePath);
  if (real !== filePath) throw Error('请发送规范的真实文件路径');
  const st = fs.lstatSync(real);
  if (!st.isFile() || st.isSymbolicLink()) throw Error('只能发送普通文件');
  if (!st.size) throw Error('不能发送空文件');
  if (st.size > MAX_UPLOAD_BYTES) throw Error('文件太大，QQ 最多发送 200MB');
  fs.accessSync(real, fs.constants.R_OK);
  const protectedRoot = agentDir ? path.resolve(agentDir) : '';
  if (protectedRoot && (real === protectedRoot || real.startsWith(protectedRoot + path.sep)) &&
      /(?:^|\/)(?:auth\.json|models\.json|models-store\.json|chat-bridge)(?:\/|$)/.test(real)) {
    throw Error('不能发送受保护的文件');
  }
  const filename = safeFilename(path.basename(real));
  return {real, size: st.size, filename, fileType: qqMediaFileType(filename)};
}

function md5Hex(data) { return crypto.createHash('md5').update(data).digest('hex'); }

async function hashFile(filePath) {
  const md5 = crypto.createHash('md5');
  const sha1 = crypto.createHash('sha1');
  const md5_10m = crypto.createHash('md5');
  let seen = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    md5.update(chunk);
    sha1.update(chunk);
    if (seen < MD5_10M_BYTES) {
      md5_10m.update(chunk.subarray(0, Math.min(chunk.length, MD5_10M_BYTES - seen)));
    }
    seen += chunk.length;
  }
  return {md5: md5.digest('hex'), sha1: sha1.digest('hex'), md5_10m: md5_10m.digest('hex')};
}

function defaultTransport(urlString, {method = 'POST', headers = {}, body, signal, timeoutMs = 120000} = {}) {
  const target = new URL(urlString);
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return Promise.reject(Error('QQ 上传地址协议无效'));
  const lib = target.protocol === 'https:' ? https : http;
  const payload = body === undefined ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
  const finalHeaders = {...headers};
  if (payload) finalHeaders['Content-Length'] = String(payload.length);
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => { if (!settled) { settled = true; clearTimeout(timer); if (signal) signal.removeEventListener('abort', abort); fn(value); } };
    const req = lib.request({
      protocol: target.protocol, hostname: target.hostname, port: target.port || undefined,
      path: target.pathname + target.search, method, headers: finalHeaders,
    }, res => {
      const chunks = [];
      let bytes = 0;
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) { req.destroy(Error('QQ 接口响应过大')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => done(resolve, {status: res.statusCode || 0, headers: res.headers || {}, body: Buffer.concat(chunks)}));
      res.on('error', err => done(reject, err));
    });
    req.on('error', err => done(reject, err));
    const timer = setTimeout(() => req.destroy(Error('QQ 请求超时')), timeoutMs);
    const abort = () => req.destroy(Error('QQ 请求已取消'));
    if (signal) {
      if (signal.aborted) return done(reject, Error('QQ 请求已取消'));
      signal.addEventListener('abort', abort, {once: true});
    }
    if (payload) req.write(payload);
    req.end();
  });
}

async function apiCall(transport, baseUrl, endpoint, {token, payload, signal, timeoutMs} = {}) {
  const body = payload === undefined ? undefined : Buffer.from(JSON.stringify(payload));
  const headers = {Authorization: 'QQBot ' + token};
  if (body) headers['Content-Type'] = 'application/json';
  const response = await transport(String(baseUrl).replace(/\/$/, '') + endpoint, {
    method: 'POST', headers, body, signal, timeoutMs,
  });
  let data = {};
  try { data = JSON.parse(response.body?.toString('utf8') || '{}'); } catch {}
  if (response.status < 200 || response.status >= 300) {
    const reason = data.message || data.msg || data.err_msg || ('HTTP ' + response.status);
    const error = Error('QQ API ' + reason + (data.code ? ' (' + data.code + ')' : ''));
    error.status = response.status;
    error.qqCode = data.code;
    throw error;
  }
  if (typeof data.code === 'number' && data.code !== 0) {
    throw Error('QQ API ' + (data.message || data.msg || ('code ' + data.code)));
  }
  return data;
}

async function readPart(fd, offset, length) {
  const buffer = Buffer.allocUnsafe(length);
  const read = fs.readSync(fd, buffer, 0, length, offset);
  return buffer.subarray(0, read);
}

async function uploadQQFile({filePath, agentDir, openid, token, baseUrl = 'https://api.bot.qq.com', transport = defaultTransport, signal}) {
  if (!openid || typeof openid !== 'string') throw Error('QQ 收件人无效');
  if (!token) throw Error('QQ 访问凭据缺失');
  const info = inspectOutboundFile(filePath, agentDir);
  const hashes = await hashFile(info.real);
  const prefix = '/v2/users/' + encodeURIComponent(openid);

  const prepared = await apiCall(transport, baseUrl, prefix + '/upload_prepare', {
    token, signal, payload: {
      file_type: info.fileType,
      file_size: String(info.size),
      file_name: info.filename,
      md5: hashes.md5,
      sha1: hashes.sha1,
      md5_10m: hashes.md5_10m,
    },
  });
  const uploadId = prepared.upload_id;
  const blockSize = Number(prepared.block_size) || DEFAULT_BLOCK_SIZE;
  if (!uploadId || !Number.isFinite(blockSize) || blockSize <= 0 ||
      !Array.isArray(prepared.parts) || !prepared.parts.length) {
    throw Error('QQ 上传接口没有返回分片信息');
  }

  const parts = [...prepared.parts].sort((a, b) => Number(a.index) - Number(b.index));
  const fd = fs.openSync(info.real, 'r');
  let offset = 0;
  try {
    for (const part of parts) {
      const index = Number(part.index);
      // QQ numbers parts from 1 (observed: a one-part upload has index 1), so
      // offsets cannot be index * block_size; follow the returned order instead.
      if (!Number.isInteger(index) || index < 0) throw Error('QQ 上传分片序号无效');
      const requested = Number(part.block_size) || blockSize;
      const length = Math.min(requested, info.size - offset);
      if (length <= 0) throw Error('QQ 上传分片大小无效');
      const chunk = await readPart(fd, offset, length);
      if (chunk.length !== length) throw Error('QQ 上传文件读取不完整');
      const presigned = String(part.presigned_url || '');
      if (!presigned) throw Error('QQ 上传缺少分片地址');
      const put = await transport(presigned, {
        method: 'PUT',
        headers: {'Content-Type': 'application/octet-stream', 'Content-Length': String(chunk.length)},
        body: chunk,
        signal,
        timeoutMs: 10 * 60 * 1000,
      });
      if (put.status < 200 || put.status >= 300) {
        const error = Error('QQ 分片上传 HTTP ' + put.status);
        error.status = put.status;
        throw error;
      }
      await apiCall(transport, baseUrl, prefix + '/upload_part_finish', {
        token, signal, payload: {
          upload_id: uploadId,
          part_index: index,
          block_size: String(chunk.length),
          md5: md5Hex(chunk),
        },
      });
      offset += chunk.length;
    }
    if (offset !== info.size) throw Error('QQ 上传分片未覆盖整个文件');
  } finally {
    fs.closeSync(fd);
  }

  const merged = await apiCall(transport, baseUrl, prefix + '/files', {
    token, signal, payload: {
      file_type: info.fileType,
      srv_send_msg: false,
      file_name: info.filename,
      upload_id: uploadId,
    },
  });
  if (!merged.file_info) throw Error('QQ 上传接口没有返回 file_info');
  return {
    fileInfo: merged.file_info,
    ttl: Number(merged.ttl) || 0,
    fileUuid: merged.file_uuid || '',
    filename: info.filename,
    fileType: info.fileType,
    size: info.size,
  };
}

module.exports = {
  MAX_UPLOAD_BYTES, qqMediaFileType, safeFilename, inspectOutboundFile,
  hashFile, uploadQQFile, defaultTransport,
};
