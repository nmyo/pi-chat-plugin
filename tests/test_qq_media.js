'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const media = require('../bridges/qq-media');

const md5 = data => crypto.createHash('md5').update(data).digest('hex');

test('QQ file types follow the official media categories', () => {
  assert.equal(media.qqMediaFileType('cat.png'), 1);
  assert.equal(media.qqMediaFileType('clip.MP4'), 2);
  assert.equal(media.qqMediaFileType('voice.silk'), 3);
  assert.equal(media.qqMediaFileType('notes.txt'), 4);
});

test('chunked QQ upload hashes, uploads parts in order and merges the file', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-media-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const filePath = path.join(dir, 'clip.mp4');
  const data = Buffer.from('abcdefghij');
  fs.writeFileSync(filePath, data);
  const calls = [];
  const transport = async (url, options = {}) => {
    const body = Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body || '');
    calls.push({url, method: options.method, headers: options.headers || {}, body: body.toString()});
    if (url.endsWith('/upload_prepare')) {
      return {status: 200, body: Buffer.from(JSON.stringify({
        upload_id: 'up-1',
        block_size: '4',
        parts: [
          {index: 3, block_size: 2, presigned_url: 'https://cdn.example/part/3'},
          {index: 1, block_size: 4, presigned_url: 'https://cdn.example/part/1'},
          {index: 2, block_size: 4, presigned_url: 'https://cdn.example/part/2'},
        ],
      }))};
    }
    if (url.startsWith('https://cdn.example/')) return {status: 200, body: Buffer.alloc(0)};
    if (url.endsWith('/upload_part_finish')) return {status: 200, body: Buffer.from('{}')};
    if (url.endsWith('/files')) {
      return {status: 200, body: Buffer.from(JSON.stringify({file_info: 'FILE-INFO', ttl: 3600, file_uuid: 'uuid-1'}))};
    }
    throw Error('unexpected request ' + url);
  };

  const result = await media.uploadQQFile({filePath, agentDir: dir, openid: 'user-1', token: 'token-1', transport});
  assert.deepEqual(result, {fileInfo: 'FILE-INFO', ttl: 3600, fileUuid: 'uuid-1', filename: 'clip.mp4', fileType: 2, size: 10});

  assert.deepEqual(calls.map(c => c.method + ' ' + c.url), [
    'POST https://api.bot.qq.com/v2/users/user-1/upload_prepare',
    'PUT https://cdn.example/part/1',
    'POST https://api.bot.qq.com/v2/users/user-1/upload_part_finish',
    'PUT https://cdn.example/part/2',
    'POST https://api.bot.qq.com/v2/users/user-1/upload_part_finish',
    'PUT https://cdn.example/part/3',
    'POST https://api.bot.qq.com/v2/users/user-1/upload_part_finish',
    'POST https://api.bot.qq.com/v2/users/user-1/files',
  ]);
  const prepare = JSON.parse(calls[0].body);
  assert.equal(calls[0].headers.Authorization, 'QQBot token-1');
  assert.equal(prepare.file_type, 2);
  assert.equal(prepare.file_size, '10');
  assert.equal(prepare.file_name, 'clip.mp4');
  assert.equal(prepare.md5, md5(data));
  assert.equal(prepare.sha1, crypto.createHash('sha1').update(data).digest('hex'));
  assert.equal(prepare.md5_10m, md5(data));

  assert.equal(calls[1].headers.Authorization, undefined, 'presigned PUT must not carry the QQ token');
  assert.equal(calls[1].body, 'abcd');
  assert.equal(calls[1].headers['Content-Length'], '4');
  assert.equal(calls[3].body, 'efgh');
  assert.equal(calls[5].body, 'ij');
  for (const [i, chunk] of [['abcd', 4], ['efgh', 4], ['ij', 2]].entries()) {
    const finish = JSON.parse(calls[2 + i * 2].body);
    assert.equal(finish.upload_id, 'up-1');
    assert.equal(finish.part_index, i + 1);
    assert.equal(finish.block_size, String(chunk[1]));
    assert.equal(finish.md5, md5(chunk[0]));
  }
  assert.deepEqual(JSON.parse(calls[7].body), {
    file_type: 2, srv_send_msg: false, file_name: 'clip.mp4', upload_id: 'up-1',
  });
});

test('hashFile limits md5_10m to the first 10002432 bytes', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hash-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const filePath = path.join(dir, 'big.bin');
  const data = Buffer.alloc(10002432 + 10, 7);
  fs.writeFileSync(filePath, data);
  const hashes = await media.hashFile(filePath);
  assert.equal(hashes.md5, md5(data));
  assert.equal(hashes.md5_10m, md5(data.subarray(0, 10002432)));
  assert.notEqual(hashes.md5, hashes.md5_10m);
});

test('QQ upload refuses protected or non-canonical files and reports API errors', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-media-refuse-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const secret = path.join(dir, 'auth.json');
  fs.writeFileSync(secret, 'secret');
  assert.throws(() => media.inspectOutboundFile(secret, dir), /受保护/);
  const filePath = path.join(dir, 'clip.mp4');
  fs.writeFileSync(filePath, 'x');
  const link = path.join(dir, 'link.mp4');
  fs.symlinkSync(filePath, link);
  assert.throws(() => media.inspectOutboundFile(link, dir), /规范/);
  const empty = path.join(dir, 'empty.mp4');
  fs.writeFileSync(empty, '');
  assert.throws(() => media.inspectOutboundFile(empty, dir), /空文件/);

  const transport = async () => ({status: 400, body: Buffer.from(JSON.stringify({code: 40034, message: 'bad request'}))});
  await assert.rejects(
    media.uploadQQFile({filePath, agentDir: dir, openid: 'u', token: 't', transport}),
    /bad request \(40034\)/);
});
