'use strict';
// What a person typed after `/tg`, `/qq` or `/wx`. These commands are the only way in
// to the credentials and the whitelist, and the one thing they must never do is read
// the rest of the line as a secret. The reported symptom was the opposite of the
// intent: a mistyped subcommand was answered with "凭据不能写在参数里", which tells
// nobody what to type instead. The extension is loaded here for real, with a stub
// host, because a string in the source is not proof that the handler reaches it.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL, fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cred-args-'));

// The extension is copied out so Node will load it as a module; `lib` stays the real
// one, reached through a symlink, so the code under test is the shipped code.
fs.mkdirSync(path.join(dir, 'extensions'));
// Keep the systemd stub isolated even when /reload evicts the module cache.
fs.mkdirSync(path.join(dir, 'lib'));
for (const file of fs.readdirSync(path.join(ROOT, 'lib'))) {
  if (file !== 'service-manager.js') fs.symlinkSync(path.join(ROOT,'lib',file),path.join(dir,'lib',file));
}
fs.copyFileSync(path.join(ROOT, 'extensions', 'credentials.mjs'),
                path.join(dir, 'extensions', 'credentials.mjs'));

process.env.PI_AGENT_DIR = dir;
const managed = require(path.join(ROOT, 'lib', 'credentials.js')).credentialDirectory(dir);
const platforms = path.join(dir, 'platforms.json');
const sessions = path.join(dir, 'sessions');
const settings = {
  telegram: {user_id: 42, token_file: path.join(managed, 'token'), session_dir: sessions},
  qq: {appid_file: path.join(managed, 'appid'), secret_file: path.join(managed, 'secret'),
       user_openid_file: path.join(managed, 'owner'), session_dir: sessions + '-qq'},
  weixin: {account_file: path.join(managed, 'account'), session_dir: sessions + '-wx',
           state_dir: sessions + '-wx-state'},
};
fs.writeFileSync(platforms, JSON.stringify(settings, null, 2));
fs.writeFileSync(path.join(managed, 'owner'), 'OWNER\n', {mode:0o600});
fs.writeFileSync(path.join(managed, 'token'), JSON.stringify({userId: 42}));
fs.writeFileSync(path.join(managed, 'account'), JSON.stringify({owner: 'wxid_owner'}), {mode:0o600});
process.env.PI_PLATFORM_CONFIG = platforms;

// Two modules the handlers would otherwise talk to the host through: the TTY check
// (this process has no terminal) and systemd (a test does not restart services).
const credentials = require(path.join(ROOT, 'lib', 'credentials.js'));
const original = {terminalAllowed: credentials.terminalAllowed};
credentials.terminalAllowed = () => true;
const managerPath = path.join(dir,'lib','service-manager.js');
fs.writeFileSync(managerPath, 'exports.createManager = () => { throw Error("stale manager"); };');
require(managerPath);
fs.writeFileSync(managerPath, `
  exports.controls = [];
  exports.createManager = () => ({control: async (platform,action) => exports.controls.push([platform,action])});
  exports.preparePlatform = () => {};
`);
const uid = process.getuid;
process.getuid = () => 0;

const {default: install} = await import(pathToFileURL(path.join(dir, 'extensions', 'credentials.mjs')).href);
const {controls} = require(managerPath);

const commands = new Map();
const notices = [];
install({
  on() {},
  registerCommand(name, spec) { commands.set(name, spec); },
  async setModel() {},
});
const ctx = {
  mode: 'tui',
  ui: {
    notify(message, level) { notices.push({message, level}); },
    async confirm() { return false; },
    custom(_render) { return undefined; },
  },
};

async function run(name, args) {
  notices.length = 0;
  await commands.get(name).handler(args, ctx);
  return notices.map((entry) => entry.message).join('\n');
}

test('local setup shows progress and IDs but masks secrets, and cancels before saving', async t => {
  for (const [name, visible] of [['qq',[true,false]],['tg',[false,true]]]) {
    const screens = [];
    const mock = t.mock.method(ctx.ui, 'custom', build => {
      let result;
      const input = build({requestRender(){}}, {fg:(_,s)=>s}, {matches:(d,k)=>d===k}, v=>{result=v;});
      input.handleInput('12345');
      screens.push(input.render(40));
      input.handleInput(screens.length===visible.length?'tui.select.cancel':'tui.select.confirm');
      return result;
    });
    assert.match(await run(name,''), /已取消设置/);
    mock.mock.restore();
    assert.equal(screens.length, visible.length);
    screens.forEach((lines,i)=>{
      assert.ok(lines[0].startsWith((i+1)+'/'+visible.length));
      assert.equal(lines.join('').includes('12345'),visible[i]);
      assert.equal(lines[2].includes('*****'),!visible[i]);
    });
  }
  assert.deepEqual(controls, []);
});

test('a mistyped subcommand lists what the command does, for all three platforms', async () => {
  const before = fs.readFileSync(platforms, 'utf8');
  for (const name of ['tg', 'qq', 'wx']) {
    for (const args of ['adduser 7', 'adduser', 'add 7', 'status', '/etc/shadow']) {
      const shown = await run(name, args);
      // Adding is not a subcommand any more: the usage has to point at the file and
      // at the two words that do exist, not at a command that was removed.
      assert.match(shown, /^用法：/, `/${name} ${args} was not answered with the usage: ${shown}`);
      // 微信没有名单：加一台机器人就是再扫一次码，用法里必须这么说。
      if (name === 'wx') assert.match(shown, /直接发 \/wx 扫码/, `/${name} ${args} did not say how a bot is added: ${shown}`);
      else assert.match(shown, /user_ids/, `/${name} ${args} did not say where an account is added: ${shown}`);
      assert.match(shown, /deluser/, `/${name} ${args} did not name the command that removes one: ${shown}`);
      assert.match(shown, new RegExp(`/${name} user `), 'the usage names the list command');
      // The wording this replaced ("请勿在命令参数中输入凭据。") only said what not to
      // do, which is what left the person guessing.
      assert.doesNotMatch(shown, /请勿/, `/${name} ${args} was answered with a refusal instead of the usage: ${shown}`);
      // Nor may the argument be dropped into the credential prompt: a handler that
      // stops recognising the word would ask for a token instead of an account id.
      assert.doesNotMatch(shown, /已取消设置|只能在本机/, `/${name} ${args} fell through to the credential prompt`);
    }
  }
  assert.equal(fs.readFileSync(platforms, 'utf8'), before, 'a typo writes nothing');
  assert.deepEqual(controls, [], 'a typo restarts nothing');
});

test('the subcommands themselves reach the whitelist', async () => {
  // Telegram and QQ keep a list of people in the file -- the documented way, and the
  // same file the setup writes. WeChat keeps accounts: the second bot below is what a
  // second scan would have written.
  const settings = JSON.parse(fs.readFileSync(platforms, 'utf8'));
  settings.telegram.user_ids = [807354928];
  const guest = path.join(managed, 'account-guest');
  fs.writeFileSync(guest, JSON.stringify({owner: 'wxid_guest', token: 't',
                                           baseUrl: 'https://ilinkai.weixin.qq.com'}), {mode:0o600});
  settings.weixin = {accounts: [
    {account_file: path.join(managed, 'account'), session_dir: sessions + '-wx', state_dir: sessions + '-wx-state'},
    {account_file: guest, session_dir: sessions + '-wx-guest', state_dir: sessions + '-wx-guest-state'},
  ]};
  fs.writeFileSync(platforms, JSON.stringify(settings, null, 2), { mode: 0o600 });

  // Telegram ids are numbers, so a word is refused with the hint instead of being
  // silently reported as an account that is not in the list.
  assert.match(await run('tg', 'deluser not-a-number'), /数字用户 ID/);
  assert.deepEqual(JSON.parse(fs.readFileSync(platforms, 'utf8')).telegram.user_ids, [807354928]);

  // A WeChat delete takes the whole bot out, and only that one.
  assert.match(await run('wx', 'deluser wxid_guest'), /已删除微信账号 wxid_guest/);
  const remaining = JSON.parse(fs.readFileSync(platforms, 'utf8')).weixin.accounts;
  assert.deepEqual(remaining.map((entry) => entry.account_file), [path.join(managed, 'account')],
                   'the guest bot is gone and the first one still points at its own directories');
  // Telegram and QQ: the configured account is not in the list and cannot be deleted.
  // WeChat: the same account is the only bot left, and removing it would leave the
  // service with nothing to run.
  for (const [name, id] of [['tg', '42'], ['qq', 'OWNER']]) {
    assert.match(await run(name, `deluser ${id}`), /凭据里配置的账号/, `/${name} lets its own account be deleted`);
  }
  assert.match(await run('wx', 'deluser wxid_owner'), /最后一个微信账号/, '/wx lets the last bot be deleted');
  // Every platform answers the list question with the colon, and says where accounts
  // come from -- the file for the two lists, the scan for WeChat.
  for (const name of ['tg', 'qq']) {
    const listed = await run(name, 'user');
    assert.match(listed, /当前名单：/, `/${name} user did not list the accounts: ${listed}`);
    assert.match(listed, /user_ids/, `/${name} user did not say where an account is added`);
  }
  const bots = await run('wx', 'user');
  assert.match(bots, /当前微信账号：wxid_owner/, '/wx user lists the bots that exist');
  assert.doesNotMatch(bots, /当前名单：/, '/wx has no whitelist to list');
  assert.deepEqual(controls.map(([platform]) => platform), ['weixin'], 'only the one delete that happened restarts a service');
  assert.deepEqual(controls[0], ['weixin', 'apply'], 'deleting a bot applies it, not merely starts the service');
});

test('an empty command still asks for the credentials, or for the WeChat scan', async () => {
  // The prompt is the whole point of the command: with no arguments the handler goes
  // on to ask, and must not be short-circuited by the usage message.
  for (const name of ['qq', 'tg', 'wx']) {
    const shown = await run(name, '');
    assert.doesNotMatch(shown, /用法：/, `/${name} without arguments answered with the usage instead of a prompt`);
  }
});

test('QQ pairs only a matching private sender and saves only after local confirmation', async t => {
  const oldSocket=globalThis.WebSocket;
  t.after(()=>{globalThis.WebSocket=oldSocket;});
  t.mock.method(globalThis,'fetch',async url=>({ok:true,json:async()=>url.endsWith('/gateway')?{url:'wss://fake'}:{access_token:'fake'}}));
  let socket,mode,previous,closed=0;
  globalThis.WebSocket=class extends EventTarget {
    static OPEN=1; readyState=1;
    constructor(){super(); socket=this; queueMicrotask(()=>this.packet({op:10,d:{heartbeat_interval:30000}}));}
    send(data){if(JSON.parse(data).op===2) queueMicrotask(()=>this.packet({op:0,t:'READY'}));}
    packet(data){this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(data)}));}
    close(){closed++;}
  };
  t.mock.method(ctx.ui,'confirm',async()=>mode==='accept');
  t.mock.method(ctx.ui,'custom',build=>new Promise(resolve=>{
    const keys={matches:(d,k)=>d===k};
    const tui={requestRender(){queueMicrotask(()=>{
      const text=widget.render(80).find(line=>line.startsWith('绑定QQ '));
      if(!text) return;
      assert.notEqual(text,previous);
      if(mode==='disconnect') {socket.dispatchEvent(new Event('close'));return;}
      if(mode==='expire') {t.mock.timers.tick(300000);return;}
      if(mode==='cancel') {previous=text;widget.handleInput('tui.select.cancel');return;}
      const send=(content,user_openid,type='C2C_MESSAGE_CREATE')=>socket.packet({op:0,t:type,d:{id:'id',content,author:{user_openid}}});
      send(text,'group','GROUP_AT_MESSAGE_CREATE');send(previous,'expired');send(text+'x','wrong');
      send(text,'paired');send(text,'late');previous=text;
    });}};
    const widget=build(tui,{fg:(_,s)=>s},keys,resolve);
    if(widget.render(80)[0].includes('QQ ·')) {widget.handleInput('12345');widget.handleInput('tui.select.confirm');}
  }));
  const before=fs.readFileSync(platforms,'utf8'),count=controls.length;
  t.mock.timers.enable({apis:['setTimeout']});
  for(mode of ['cancel','deny','expire','disconnect']) {
    assert.match(await run('qq',''),mode==='expire'?/已过期/:mode==='disconnect'?/连接失败/:/取消配对/);
    assert.equal(fs.readFileSync(platforms,'utf8'),before);
    assert.equal(controls.length,count);
  }
  mode='accept';assert.match(await run('qq',''),/已保存/);
  const file=JSON.parse(fs.readFileSync(platforms)).qq.credentials_file;
  assert.equal(JSON.parse(fs.readFileSync(file)).owner,'paired');
  assert.equal(closed,5);assert.deepEqual(controls.slice(count),[['qq','apply']]);
});

test.after(() => {
  credentials.terminalAllowed = original.terminalAllowed;
  process.getuid = uid;
  fs.rmSync(dir, {recursive: true, force: true});
});
