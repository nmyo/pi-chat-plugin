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
fs.symlinkSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'));
fs.copyFileSync(path.join(ROOT, 'extensions', 'credentials.ts'),
                path.join(dir, 'extensions', 'credentials.mts'));

const platforms = path.join(dir, 'platforms.json');
const sessions = path.join(dir, 'sessions');
const settings = {
  telegram: {user_id: 42, token_file: path.join(dir, 'token'), session_dir: sessions},
  qq: {appid_file: path.join(dir, 'appid'), secret_file: path.join(dir, 'secret'),
       user_openid_file: path.join(dir, 'owner'), session_dir: sessions + '-qq'},
  weixin: {account_file: path.join(dir, 'account'), session_dir: sessions + '-wx',
           state_dir: sessions + '-wx-state'},
};
fs.writeFileSync(platforms, JSON.stringify(settings, null, 2));
fs.writeFileSync(path.join(dir, 'owner'), 'OWNER\n');
fs.writeFileSync(path.join(dir, 'token'), JSON.stringify({userId: 42}));
fs.writeFileSync(path.join(dir, 'account'), JSON.stringify({owner: 'wxid_owner'}));
process.env.PI_PLATFORM_CONFIG = platforms;

// Two modules the handlers would otherwise talk to the host through: the TTY check
// (this process has no terminal) and systemd (a test does not restart services).
const credentials = require(path.join(ROOT, 'lib', 'credentials.js'));
const original = {terminalAllowed: credentials.terminalAllowed};
credentials.terminalAllowed = () => true;
const serviceManager = require(path.join(ROOT, 'lib', 'service-manager.js'));
const controls = [];
serviceManager.createManager = () => ({control: async (platform, action) => { controls.push([platform, action]); }});
serviceManager.preparePlatform = () => {};
const uid = process.getuid;
process.getuid = () => 0;

const {default: install} = await import(pathToFileURL(path.join(dir, 'extensions', 'credentials.mts')).href);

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

test('a mistyped subcommand lists what the command does, for all three platforms', async () => {
  const before = fs.readFileSync(platforms, 'utf8');
  for (const name of ['tg', 'qq', 'wx']) {
    for (const args of ['adduser', 'add 7', 'status', '/etc/shadow']) {
      const shown = await run(name, args === 'adduser' ? 'add 7' : args);
      assert.match(shown, new RegExp(`/${name} adduser`), `/${name} ${args} did not say how to add an account: ${shown}`);
      assert.match(shown, /deluser/, 'the usage names both directions');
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
  // Telegram ids are numbers, so a word is refused with the hint instead of being
  // written to the file as somebody's account.
  const hint = await run('tg', 'adduser not-a-number');
  assert.match(hint, /数字用户 ID/);
  assert.equal(JSON.parse(fs.readFileSync(platforms, 'utf8')).telegram.user_ids, undefined);

  assert.match(await run('tg', 'adduser 807354927'), /已加入白名单：807354927/);
  assert.deepEqual(JSON.parse(fs.readFileSync(platforms, 'utf8')).telegram.user_ids, [807354927]);
  assert.match(await run('qq', 'adduser 8A1B+2C/3D=='), /已加入白名单/);
  assert.match(await run('wx', 'adduser wxid_guest'), /已加入白名单/);
  // Everybody is equal: a guest is added and removed by the same commands.
  assert.match(await run('wx', 'deluser wxid_guest'), /已从白名单移除/);
  // `/wx user` is the list; `/qq user` and `/tg user` answer the same way.
  for (const name of ['tg', 'qq', 'wx']) {
    const listed = await run(name, 'user');
    // The colon matters: the usage line also says "看当前名单", so a message that
    // merely mentions the list is not the list.
    assert.match(listed, /当前名单：/, `/${name} user did not list the accounts: ${listed}`);
  }
  assert.deepEqual(controls.map(([platform]) => platform).sort(), ['qq', 'telegram', 'weixin', 'weixin']);
});

test('an empty command still asks for the credentials, or for the WeChat scan', async () => {
  // The prompt is the whole point of the command: with no arguments the handler goes
  // on to ask, and must not be short-circuited by the usage message.
  for (const name of ['qq', 'tg', 'wx']) {
    const shown = await run(name, '');
    assert.doesNotMatch(shown, /adduser/, `/${name} without arguments answered with the usage instead of a prompt`);
  }
});

test.after(() => {
  credentials.terminalAllowed = original.terminalAllowed;
  process.getuid = uid;
  fs.rmSync(dir, {recursive: true, force: true});
});
