'use strict';
// `/wx` 的问题是：链接一出，命令就陪着扫码等待，终端在这期间什么都干不了。
// 这个测试走真实的扩展入口和真实的登录代码，只把微信接口换成一个可以卡住、可以被
// 取消的假接口，盯住三件事：命令立刻返回、链接出现在输入框上方、取消之后不写账号。
//
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL, fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-scan-'));

// 扩展拷到临时目录，lib 用软链指向真实实现，登录用它自己的真实代码；只有微信接口
// 是假的，因为这里要控制「扫了没扫」和「取消时请求还在不在」。
fs.mkdirSync(path.join(dir, 'extensions'));
fs.mkdirSync(path.join(dir, 'bridges'));
// Keep the systemd stub isolated even when /reload evicts the module cache.
fs.mkdirSync(path.join(dir, 'lib'));
for (const file of fs.readdirSync(path.join(ROOT, 'lib'))) {
  if (file !== 'service-manager.js') fs.symlinkSync(path.join(ROOT,'lib',file),path.join(dir,'lib',file));
}
fs.copyFileSync(path.join(ROOT, 'extensions', 'credentials.mjs'),
                path.join(dir, 'extensions', 'credentials.mjs'));
fs.symlinkSync(path.join(ROOT, 'bridges', 'weixin-login.js'),
               path.join(dir, 'bridges', 'weixin-login.js'));
fs.writeFileSync(path.join(dir, 'bridges', 'weixin-api.mjs'), `
export const state = {begins: 0, cancelled: 0, confirmed: false};
export async function beginLogin() {
  state.begins++;
  return {qrcode: 'qr', qrcode_img_content: 'https://weixin.qq.com/scan/abc'};
}
export async function loginStatus(_qrcode, _base, _code, signal) {
  if (state.expired) return {status:'expired'};
  if (state.confirmed) {
    return {status: 'confirmed', bot_token: 'secret-token', ilink_user_id: 'wxid_owner',
            ilink_bot_id: 'bot', baseurl: 'https://ilinkai.weixin.qq.com'};
  }
  return await new Promise((_resolve, reject) => {
    const stop = () => { state.cancelled++; reject(Object.assign(Error('aborted'), {name: 'AbortError'})); };
    if (signal?.aborted) return stop();
    signal?.addEventListener('abort', stop, {once: true});
  });
}
`);

const platforms = path.join(dir, 'platforms.json');
fs.writeFileSync(platforms, JSON.stringify({
  weixin: {accounts: [], session_dir: path.join(dir, 'sessions'), state_dir: path.join(dir, 'state')},
}, null, 2));
process.env.PI_PLATFORM_CONFIG = platforms;
process.env.PI_AGENT_DIR = dir;
const credentialsDir = path.join(dir, 'credentials');
fs.mkdirSync(credentialsDir, {mode: 0o700});
fs.chmodSync(credentialsDir, 0o700);

// 扩展在加载时就把这些函数接走了，所以替身要在 import 之前装好。
const credentials = require(path.join(ROOT, 'lib', 'credentials.js'));
const original = {terminalAllowed: credentials.terminalAllowed, preflightWeixin: credentials.preflightWeixin, registerWeixin: credentials.registerWeixin};
credentials.terminalAllowed = () => true;
credentials.preflightWeixin = () => credentialsDir;
const registered = [];
credentials.registerWeixin = ({file}) => { registered.push(file); return {accounts: 2}; };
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

const api = await import(pathToFileURL(path.join(dir, 'bridges', 'weixin-api.mjs')).href);
// 模拟 Pi /reload：扩展重新加载，但 CommonJS 里仍有上版扫码模块。
const loginPath = require.resolve(path.join(dir, 'bridges', 'weixin-login.js'));
const currentLogin = require(loginPath);
require.cache[loginPath].exports = {...currentLogin, SCAN_WINDOW_MS: 180000,
  login: async () => { throw Error('旧扫码模块不应继续执行'); }};
const {default: install} = await import(pathToFileURL(path.join(dir, 'extensions', 'credentials.mjs')).href);
const {controls} = require(managerPath);

const commands = new Map();
install({on() {}, registerCommand(name, spec) { commands.set(name, spec); }, async setModel() {}});

let widgets = [];
const notices = [];
const ctx = {
  mode: 'tui',
  ui: {
    notify(message, level) { notices.push({message, level}); },
    async confirm() { return true; },
    custom() { return undefined; },
    setWidget(name, lines) { widgets.push({name, lines}); },
  },
};

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));
const lastWidget = () => widgets.at(-1)?.lines;


async function run(name, args) {
  notices.length = 0;
  await commands.get(name).handler(args, ctx);
  await tick();
  return notices.map((entry) => entry.message).join('\n');
}

// 1. 链接出现之后命令必须已经返回。如果 handler 还在等扫码，这个 promise 不会在
//    两秒内结束，下面会红。
let timer;
const returned = await Promise.race([
  commands.get('wx').handler('', ctx).then(() => 'returned'),
  new Promise((resolve) => { timer = setTimeout(() => resolve('blocked'), 2000); }),
]).finally(() => clearTimeout(timer));
assert.equal(returned, 'returned', '/wx 不能在等待扫码时占住终端');

for(let i=0;i<80 && !lastWidget()?.join('').includes('扫码链接：https://');i++) await tick();
const widget = lastWidget();
assert.ok(widget, '链接出来后要挂在输入框上方');
assert.match(widget.join(''),/10 分钟/);
assert.match(widget.join('\n'), /https:\/\/weixin\.qq\.com\/scan\/abc/, 'widget 里有扫码链接');
assert.match(widget.join('\n'), /\/wx cancel/, 'widget 里说怎么取消');
assert.match(notices.map((entry) => entry.message).join('\n'), /输入框上方/, '通知里说明链接去哪找');
assert.equal(api.state.begins, 1, '一次 /wx 只申请一个二维码');

// 2. 等待中再发 /wx 不另开一个码，也不把终端拖住。
assert.match(await run('wx', ''), /已经在等待扫码/);
assert.equal(api.state.begins, 1, '等待中不重复申请二维码');

// 3. 取消：请求被打断，账号不落盘，widget 收掉。
assert.match(await run('wx', 'cancel'), /已取消扫码，没有保存账号/);
assert.equal(api.state.cancelled, 1, '取消信号真的传到了轮询上');
assert.equal(lastWidget(), undefined, '取消后 widget 收起来');
assert.deepEqual(registered, [], '取消不写配置');
assert.deepEqual(controls, [], '取消不重启服务');
assert.deepEqual(fs.readdirSync(credentialsDir), [], '取消不写账号文件');
assert.match(await run('wx', 'cancel'), /现在没有在等待扫码/, '没有等待时取消只是告知');

api.state.expired = true;
assert.match(await run('wx',''), /链接超时未连接/);
assert.equal(lastWidget(), undefined);
assert.deepEqual(registered, []);
assert.deepEqual(controls, []);
assert.deepEqual(fs.readdirSync(credentialsDir), []);
api.state.expired = false;

// 4. 扫码成功：账号文件落在凭据目录里，配置登记一次，服务应用一次。
api.state.confirmed = true;
const scanned = await run('wx', '');
assert.match(scanned, /微信账号已保存，现在共 2 个机器人/);
assert.equal(registered.length, 1, '成功才登记账号');
assert.equal(JSON.parse(fs.readFileSync(registered[0], 'utf8')).owner, 'wxid_owner');
assert.equal(fs.statSync(registered[0]).mode & 0o777, 0o600, '账号文件权限 600');
assert.deepEqual(controls, [['weixin', 'apply']], '保存后应用一次配置');
assert.equal(lastWidget(), undefined, '成功后 widget 收起来');

credentials.terminalAllowed = original.terminalAllowed;
credentials.preflightWeixin = original.preflightWeixin;
credentials.registerWeixin = original.registerWeixin;
process.getuid = uid;
fs.rmSync(dir, {recursive: true, force: true});
console.log('test_wx_scan: ok');
