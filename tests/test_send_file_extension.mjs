import assert from 'node:assert/strict';
import {mkdtemp, writeFile, symlink, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const {default: install, SEND_FILE_TITLE} = await import('../extensions/send-file.mjs');
const dir = await mkdtemp(join(tmpdir(), 'wx-send-file-'));
try {
  const installFor = (platform, extra = {}) => {
    const previous = {PI_PLATFORM: process.env.PI_PLATFORM, PI_QQ_GROUP: process.env.PI_QQ_GROUP};
    if (platform === undefined) delete process.env.PI_PLATFORM; else process.env.PI_PLATFORM = platform;
    if (extra.PI_QQ_GROUP === undefined) delete process.env.PI_QQ_GROUP; else process.env.PI_QQ_GROUP = extra.PI_QQ_GROUP;
    const tools = new Map();
    install({registerTool: tool => tools.set(tool.name, tool)});
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    return tools;
  };

  assert.equal(installFor(undefined).size, 0, 'no platform, no file tool');
  assert.equal(installFor('qq').size, 1, 'QQ private chat registers send_file');
  assert.ok(installFor('qq').get('send_file').description.includes('QQ'));
  assert.equal(installFor('qq', {PI_QQ_GROUP: '1'}).size, 0, 'QQ groups must not expose file sending');
  assert.equal(installFor('telegram').size, 1, 'Telegram registers send_file');
  assert.ok(installFor('telegram').get('send_file').description.includes('Telegram'));
  const tools = installFor('weixin');
  const tool = tools.get('send_file');
  assert.ok(tool, 'WeChat registers send_file');

  const missing = await tool.execute('1', {path: join(dir, 'missing.txt')}, undefined, undefined, {cwd: dir});
  assert.equal(missing.details.sent, false);
  assert.match(missing.content[0].text, /无法发送文件/);

  const file = join(dir, 'report.txt');
  await writeFile(file, 'hello');
  const link = join(dir, 'link.txt');
  await symlink(file, link);
  const linked = await tool.execute('2', {path: link}, undefined, undefined, {cwd: dir});
  assert.equal(linked.details.sent, false, 'a symlink path is not what the bridge accepts');

  const calls = [];
  const ctx = {cwd: dir, ui: {confirm: async (title, message) => { calls.push([title, JSON.parse(message)]); return true; }}};
  const sent = await tool.execute('3', {path: file, caption: ' 说明 '}, undefined, undefined, ctx);
  assert.equal(sent.details.sent, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], SEND_FILE_TITLE);
  assert.deepEqual(calls[0][1], {path: file, caption: '说明'});

  const refused = await tool.execute('4', {path: file}, undefined, undefined, {cwd: dir, ui: {confirm: async () => false}});
  assert.equal(refused.details.sent, false);
  console.log('test_send_file_extension: ok');
} finally {
  await rm(dir, {recursive: true, force: true});
}
