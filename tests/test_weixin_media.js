'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const media = require('../bridges/weixin-media');
const {createHandler} = require('../bridges/weixin-core');
const REPLIES = require('../shared/replies.json');

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pi-wx-media-'));
const owner = 'wxid_owner';
const msgWith = (items, text, extra = {}) => ({
  from_user_id: owner, message_type: 1, context_token: 'ctx',
  item_list: [...(text === undefined ? [] : [{type: 1, text_item: {text}}]), ...items], ...extra,
});
const imageItem = (aeskey = '') => ({
  type: 2, image_item: {aeskey, mid_size: 123, media: {encrypt_query_param: 'img-param', aes_key: ''}},
});

test('attachment metadata and keys cover images, voice, files and video', () => {
  const image = media.attachmentOfItem(imageItem('a'.repeat(32)));
  assert.equal(image.kind, 'image');
  assert.equal(image.size, 123);
  assert.equal(image.aesKey, 'a'.repeat(32));

  const voice = media.attachmentOfItem({type: 3, voice_item: {len: 7, media: {encrypt_query_param: 'v', aes_key: 'k'}}});
  assert.equal(voice.kind, 'audio');
  assert.equal(voice.size, 7);

  const file = media.attachmentOfItem({type: 4, file_item: {file_name: '报告.pdf', len: '90', media: {encrypt_query_param: 'f', aes_key: 'k'}}});
  assert.equal(file.kind, 'file');
  assert.equal(file.filename, '报告.pdf');
  assert.equal(file.size, 90);

  const video = media.attachmentOfItem({type: 5, video_item: {video_size: 4096, play_length: 12, media: {encrypt_query_param: 'm', aes_key: 'k'}}});
  assert.equal(video.kind, 'video');
  assert.equal(video.size, 4096);
  assert.equal(video.duration, 12);

  assert.equal(media.uploadMediaType('photo.PNG'), 1);
  assert.equal(media.uploadMediaType('clip.mov'), 2);
  assert.equal(media.uploadMediaType('voice.silk'), 4);
  assert.equal(media.uploadMediaType('report.pdf'), 3);

  const raw = Buffer.alloc(16, 7);
  const hex = raw.toString('hex');
  assert.deepEqual(media.parseAesKey(hex), raw);
  assert.deepEqual(media.parseAesKey(raw.toString('base64')), raw);
  assert.deepEqual(media.parseAesKey(Buffer.from(hex).toString('base64')), raw);
  assert.throws(() => media.parseAesKey('not-a-key'), /格式/);
});

test('only trusted HTTPS CDN origins are accepted', () => {
  assert.match(media.downloadUrl({media: {encrypt_query_param: 'abc'}}), /^https:\/\/novac2c\.cdn\.weixin\.qq\.com\/c2c\/download\?/);
  assert.throws(() => media.trustedCdnUrl('http://novac2c.cdn.weixin.qq.com/c2c'), /不可信/);
  assert.throws(() => media.trustedCdnUrl('https://evil.example/x'), /不可信/);
  assert.throws(() => media.trustedCdnUrl('https://novac2c.cdn.weixin.qq.com.evil.example/x'), /不可信/);
  assert.throws(() => media.trustedCdnUrl('https://user:pass@novac2c.cdn.weixin.qq.com/x'), /不可信/);
  assert.throws(() => media.downloadUrl({media: {full_url: 'https://evil.example/x'}}), /不可信/);
});

test('a small image with a caption reaches Pi as an image plus its path', async () => {
  const asks = [], replies = [], received = [], analyzed = [];
  const handle = createHandler({
    users: [owner],
    ask: async (text, _msg, _turn, images) => { asks.push({text, images}); return 'answer'; },
    send: async (_msg, text) => replies.push(text),
    media: {
      receive: async att => { received.push(att); return {path: '/srv/pi-wx/uploads/weixin/photo.jpg'}; },
      analyze: async (att, filePath) => { analyzed.push([att.kind, filePath]); return {images: [{type: 'image', data: 'AAAA', mimeType: 'image/jpeg'}], videoInfo: null}; },
    },
  });
  await handle(msgWith([imageItem('a'.repeat(32))], '这是什么？'));
  assert.equal(received.length, 1);
  assert.equal(received[0].kind, 'image');
  assert.deepEqual(analyzed, [['image', '/srv/pi-wx/uploads/weixin/photo.jpg']]);
  assert.equal(asks.length, 1);
  assert.equal(asks[0].images.length, 1);
  assert.equal(asks[0].images[0].mimeType, 'image/jpeg');
  assert.match(asks[0].text, /\/srv\/pi-wx\/uploads\/weixin\/photo\.jpg/);
  assert.match(asks[0].text, /这是什么？/);
  assert.deepEqual(replies, ['answer']);
});

test('an old deployment without media support still ignores non-text items', async () => {
  let ran = false;
  const handle = createHandler({users: [owner], ask: async () => { ran = true; }, send: async () => {}});
  await handle(msgWith([imageItem()]));
  assert.equal(ran, false);
});

test('a large video waits for confirmation, then keeps its caption and requirement', async () => {
  const asks = [], replies = [], received = [], analyzed = [];
  const askMsgs = [], sendMsgs = [];
  const video = {type: 5, video_item: {video_size: 11 * 1024 * 1024, play_length: 30,
    media: {encrypt_query_param: 'vid', aes_key: 'a'.repeat(32)}}};
  const handle = createHandler({
    users: [owner],
    ask: async (text, msg, _turn, images) => { asks.push({text, images}); askMsgs.push(msg); return 'done'; },
    send: async (msg, text) => { replies.push(text); sendMsgs.push(msg); },
    media: {
      receive: async att => { received.push(att); return {path: '/tmp/video.mp4'}; },
      analyze: async () => { analyzed.push(true); return {images: [{type: 'image', data: 'FRAME', mimeType: 'image/jpeg'}], videoInfo: {frames: 1, duration: 30, width: 640, height: 360}}; },
    },
  });
  await handle(msgWith([video], '看看这个视频'));
  assert.equal(received.length, 0, 'nothing is downloaded before the user agrees');
  assert.equal(asks.length, 0);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /视频/);
  assert.match(replies[0], /10\.0 ?MB|11\.0 ?MB/);

  await handle(msgWith([], 'n'));
  assert.equal(received.length, 0);
  assert.equal(replies.at(-1), REPLIES.declined);

  await handle(msgWith([video], '看看这个视频'));
  assert.equal(replies.length, 3);
  await handle(msgWith([], 'y 提取关键画面', {context_token: 'ctx-confirm'}));
  assert.equal(askMsgs.at(-1).context_token, 'ctx-confirm', 'the answer uses the confirmation message token');
  assert.equal(sendMsgs.at(-1).context_token, 'ctx-confirm');
  assert.equal(received.length, 1);
  assert.equal(analyzed.length, 1);
  assert.equal(asks.length, 1);
  assert.equal(asks[0].images.length, 1);
  assert.match(asks[0].text, /看看这个视频/);
  assert.match(asks[0].text, /提取关键画面/);
  assert.match(asks[0].text, /30\.0/);
  assert.equal(replies.at(-1), 'done');
});

test('several pending media require an explicit number and only take one', async () => {
  const replies = [], received = [];
  const big = {type: 4, file_item: {file_name: 'a.bin', len: 12 * 1024 * 1024, media: {encrypt_query_param: 'f', aes_key: 'k'}}};
  const handle = createHandler({
    users: [owner],
    ask: async () => 'done',
    send: async (_msg, text) => replies.push(text),
    media: {receive: async att => { received.push(att.filename); return {path: '/tmp/a.bin'}; }, analyze: async () => ({images: [], videoInfo: null})},
  });
  await handle(msgWith([big]));
  await handle(msgWith([{...big, file_item: {...big.file_item, file_name: 'b.bin'}}]));
  await handle(msgWith([], 'y'));
  assert.match(replies.at(-1), /1\. /);
  assert.match(replies.at(-1), /2\. /);
  assert.equal(received.length, 0, 'ambiguity never picks a file');
  await handle(msgWith([], '处理 2'));
  assert.deepEqual(received, ['b.bin']);
  assert.equal(replies.at(-1), 'done');
  await handle(msgWith([], 'y'));
  assert.deepEqual(received, ['b.bin', 'a.bin']);
  assert.equal(replies.at(-1), 'done');
  await handle(msgWith([], 'y'));
  assert.equal(replies.at(-1), REPLIES.no_pending_media);
});

test('an encrypted CDN download is decrypted into the shared uploads directory', async t => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const uploads = path.join(dir, 'uploads', 'weixin');
  const key = crypto.randomBytes(16);
  const plain = Buffer.from('hello encrypted weixin image');
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  let requested;
  t.mock.method(fs, 'statfsSync', () => ({bavail: 1e9, bsize: 4096}));
  t.mock.method(globalThis, 'fetch', async url => {
    requested = String(url);
    return new Response(encrypted, {status: 200});
  });
  const att = {kind: 'image', filename: '', size: plain.length, aesKey: key.toString('hex'),
    media: {encrypt_query_param: 'download-param'}};
  const out = await media.receiveWeixinMedia(att, {uploadsDir: uploads});
  assert.ok(out.path, out.reason);
  assert.equal(requested, media.CDN_BASE + '/download?encrypted_query_param=download-param');
  assert.deepEqual(fs.readFileSync(out.path), plain);
  assert.match(path.basename(out.path), /\.jpg$/);
  assert.equal(fs.statSync(out.path).mode & 0o777, 0o600);
  const rejected = await media.receiveWeixinMedia({kind: 'file', filename: 'x', size: 1, aesKey: '',
    media: {encrypt_query_param: '', full_url: 'https://evil.example/file'}}, {uploadsDir: uploads});
  assert.ok(!rejected.path);
  assert.match(rejected.reason, /拿不到这个文件/);
});

test('an outbound video is encrypted, uploaded and wrapped as a video_item', async t => {
  const dir = temp();
  const oldFfprobe = process.env.PI_FFPROBE;
  process.env.PI_FFPROBE = '/bin/false';
  t.after(() => { if (oldFfprobe === undefined) delete process.env.PI_FFPROBE; else process.env.PI_FFPROBE = oldFfprobe; });
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const filePath = path.join(dir, '示例 视频.mp4');
  const plain = Buffer.concat([Buffer.from('outbound video bytes'), crypto.randomBytes(37)]);
  fs.writeFileSync(filePath, plain);
  let options, uploadUrl, uploadedCipher;
  const api = {getUploadUrl: async (_account, opts) => { options = opts; return {upload_param: 'UPLOAD-PARAM'}; }};
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    uploadUrl = String(url);
    const chunks = [];
    for await (const chunk of init.body) chunks.push(chunk);
    uploadedCipher = Buffer.concat(chunks);
    return new Response(null, {status: 200, headers: {'x-encrypted-param': 'DOWNLOAD-PARAM'}});
  });
  const account = {owner};
  const result = await media.uploadWeixinFile({api, account, filePath, agentDir: dir});
  assert.match(uploadUrl, /^https:\/\/novac2c\.cdn\.weixin\.qq\.com\/c2c\/upload\?/);
  assert.match(uploadUrl, /encrypted_query_param=UPLOAD-PARAM/);
  assert.match(uploadUrl, /filekey=/);
  assert.equal(options.to, owner);
  assert.equal(options.mediaType, 2, 'videos use the VIDEO upload pipeline');
  assert.equal(options.rawsize, plain.length);
  assert.equal(options.filesize, Math.floor(plain.length / 16) * 16 + 16);
  assert.equal(options.rawfilemd5, crypto.createHash('md5').update(plain).digest('hex'));
  assert.match(options.aeskeyHex, /^[0-9a-f]{32}$/);
  assert.equal(result.encryptedQueryParam, 'DOWNLOAD-PARAM');
  assert.equal(result.aesKeyForApi, Buffer.from(options.aeskeyHex, 'utf8').toString('base64'));
  const decipher = crypto.createDecipheriv('aes-128-ecb', Buffer.from(options.aeskeyHex, 'hex'), null);
  assert.deepEqual(Buffer.concat([decipher.update(uploadedCipher), decipher.final()]), plain);
  assert.equal(result.plaintextMd5, crypto.createHash('md5').update(plain).digest('hex'));
  assert.equal(result.mediaType, 2);
  const item = media.buildMediaItem(result);
  assert.deepEqual(item, {
    type: 5,
    video_item: {
      media: {encrypt_query_param: 'DOWNLOAD-PARAM', aes_key: result.aesKeyForApi, encrypt_type: 1},
      video_size: result.ciphertextSize,
      video_md5: result.plaintextMd5,
    },
  });
  const withDuration = media.buildMediaItem({...result, duration: 12.4});
  assert.equal(withDuration.video_item.play_length, 12);
  const fileResult = {...result, filename: '报告.pdf', mediaType: 3};
  assert.deepEqual(media.buildFileItem(fileResult), {
    type: 4,
    file_item: {
      media: {encrypt_query_param: 'DOWNLOAD-PARAM', aes_key: result.aesKeyForApi, encrypt_type: 1},
      file_name: '报告.pdf',
      len: String(plain.length),
    },
  });
});

test('outbound upload prefers upload_full_url returned by WeChat', async t => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const filePath = path.join(dir, 'clip.mp4');
  fs.writeFileSync(filePath, 'video bytes');
  const oldFfprobe = process.env.PI_FFPROBE;
  process.env.PI_FFPROBE = '/bin/false';
  t.after(() => { if (oldFfprobe === undefined) delete process.env.PI_FFPROBE; else process.env.PI_FFPROBE = oldFfprobe; });
  let uploadUrl;
  const api = {getUploadUrl: async () => ({
    upload_param: 'SHOULD-NOT-BE-USED',
    upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=FULL&filekey=K',
  })};
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    uploadUrl = String(url);
    for await (const _chunk of init.body) {}
    return new Response(null, {status: 200, headers: {'x-encrypted-param': 'FULL-PARAM'}});
  });
  const result = await media.uploadWeixinFile({api, account: {owner}, filePath, agentDir: dir});
  assert.equal(uploadUrl, 'https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=FULL&filekey=K');
  assert.equal(result.encryptedQueryParam, 'FULL-PARAM');
});

test('outbound upload refuses untrusted upload URLs and protected credential files', async t => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const filePath = path.join(dir, 'report.txt');
  fs.writeFileSync(filePath, 'data');
  t.mock.method(globalThis, 'fetch', async () => { throw Error('must not fetch untrusted URL'); });
  await assert.rejects(media.uploadWeixinFile({
    api: {getUploadUrl: async () => ({upload_full_url: 'https://evil.example/upload'})},
    account: {owner}, filePath, agentDir: dir,
  }), /不可信/);

  const secret = path.join(dir, 'auth.json');
  fs.writeFileSync(secret, 'secret');
  await assert.rejects(media.inspectOutboundFile(secret, dir), /受保护/);
});
