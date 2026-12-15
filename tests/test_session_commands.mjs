// Behavioural checks for /schedule, the one Pi command /help lists that lives in
// extensions/session-manager.ts. /model and /new are bridge commands now: their
// behaviour is checked where the RPC answers are interpreted (test_telegram_gateway.py,
// test_qq_gateway.js, test_weixin_rpc.js, test_weixin_bridge.js). /sessions was removed
// along with the rest of the session-inspection surface (see docs/usage.md).
//
// These handlers live in extensions/session-manager.ts and were only ever checked
// for *registration* -- that a handler of the right shape existed. Nothing called
// them, so their argument parsing, their refusal branches and the text they report
// could break without a single test noticing.
//
// The real source is loaded with a stub ExtensionAPI. Copying the handlers here
// would test the copy.
import {stat, mkdtemp, writeFile, rm, mkdir, copyFile, readFile, readdir} from "node:fs/promises";
import {existsSync as exists} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import assert from "node:assert/strict";

const ROOT = new URL("..", import.meta.url).pathname;
const dir = await mkdtemp(join(tmpdir(), "sescmd-"));

// The extension reads these at import time, so they must be set before the import.
process.env.PI_MODEL_STATE_FILE = join(dir, "model-state.json");
process.env.PI_SCHEDULE_DIR = join(dir, "schedule");
process.env.PI_BRIDGE_ROOT = join(dir, "root");
process.env.PI_PLATFORM = "telegram";
await mkdir(join(dir, "root", "bridges"), {recursive: true});
await writeFile(join(dir, "root", "bridges", "notify.py"), "# stub\n");

const commands = new Map();
const pi = {
  on() {},
  registerCommand(name, def) { commands.set(name, def); },
  async setModel(model) { pi.lastModel = model; return pi.setModelResult ?? true; },
  setModelResult: true,
};
// A .mts copy loads as ESM even though the package itself has no "type": "module".
const modulePath = join(dir, "session-manager.mts");
await copyFile(join(ROOT, "extensions/session-manager.ts"), modulePath);
const extension = await import(modulePath);
extension.default(pi);

const notices = [];
function context(over = {}) {
  const ctx = {
    ui: {notify: (text, level) => notices.push(`${level ?? "info"}:${text}`)},
    model: {provider: "ccproxy", id: "deepseek/deepseek-v4.1-flash"},
    modelRegistry: {
      getAvailable: () => [
        {provider: "ccproxy", id: "deepseek/deepseek-v4.1-flash"},
        {provider: "ccproxy", id: "deepseek/deepseek-v4.1-pro"},
        {provider: "other", id: "m3", name: "Model Three"},
      ],
    },
    ...over,
  };
  return ctx;
}
async function run(name, args, ctx) {
  notices.length = 0;
  await commands.get(name).handler(args, ctx ?? context());
  return notices.join("\n");
}
const cleanup = () => rm(dir, {recursive: true, force: true});

// ---------------------------------------------------------------- /schedule
// The parser is the part that decides whether a reminder exists at all; a wrong
// answer here silently creates nothing (or something at the wrong time).
{
  assert.match(await run("schedule", ""), /用法：\/schedule once/, "no arguments explains the syntax");
  assert.match(await run("schedule", "once soon 提醒我喝水"), /用法：\/schedule once/, "an unparseable delay is refused");
  assert.match(await run("schedule", "daily 25:00 提醒我喝水"), /用法：\/schedule/, "an impossible hour is refused");
  assert.match(await run("schedule", "hourly 5m x"), /用法：\/schedule once/, "an unknown kind is refused");
}
// A well-formed request with no content is refused instead of scheduling an empty
// message. This is the last refusal before anything is written, so it is safe here.
assert.match(await run("schedule", "once 5m"), /定时内容不能为空/, "an empty reminder is refused");

// --------------------------------------- /schedule writes real unit files
// Every reminder request used to answer "创建定时任务失败。" because the handler
// called `writeFile` without importing it: the ReferenceError was caught by the
// same try/catch that reports a genuine systemd failure, so the feature looked
// broken rather than buggy. Nothing noticed because no test ever ran this
// handler -- the unit *text* was checked, the handler was not.
//
// The unit directory and systemctl are redirected: the assertions below are about
// what the handler builds and reports, and running the real manager would leave
// units on this machine.
{
  const sched = await mkdtemp(join(tmpdir(), "schcmd-"));
  const units = join(sched, "units");
  const bridge = join(sched, "root");
  await mkdir(units, {recursive: true});
  await mkdir(join(bridge, "bridges"), {recursive: true});
  await writeFile(join(bridge, "bridges", "notify.py"), "# stub\n");
  const systemctl = join(sched, "systemctl.sh");
  await writeFile(systemctl, "#!/bin/sh\nexit 0\n", {mode: 0o755});

  process.env.PI_SCHEDULE_DIR = join(sched, 'private');
  process.env.PI_REMINDER_BOT = 'test-bot';
  process.env.PI_CHAT_ID = '42';
  process.env.PI_BRIDGE_ROOT = bridge;
  process.env.PI_PLATFORM = "telegram";

  let source = await readFile(join(ROOT, "extensions/session-manager.ts"), "utf-8");
  source = source.replace('const unitDir = "/etc/systemd/system";', `const unitDir = ${JSON.stringify(units)};`);
  source = source.replaceAll('"/usr/bin/systemctl"', JSON.stringify(systemctl));
  assert.notEqual(source.indexOf(units), -1, "the unit directory redirect took effect");
  assert.equal(source.indexOf('"/etc/systemd/system"'), -1, "no write can escape to the real system");

  const schedModule = join(sched, "session-manager.mts");
  await writeFile(schedModule, source);
  const schedCommands = new Map();
  (await import(schedModule)).default({
    on() {}, registerCommand(name, def) { schedCommands.set(name, def); }, async setModel() { return true; },
  });

  const reply = [];
  const ctx = {
    ui: {notify: (text) => reply.push(text)},
    model: {provider: "ccproxy", id: "m"},
    modelRegistry: {getAvailable: () => []},
    sessionManager: {getSessionFile: () => null},
  };
  reply.length = 0;
  await schedCommands.get("schedule").handler("once 5m 提醒我喝水", ctx);
  assert.match(reply.join("\n"), /已创建定时任务 pi-once-/, "a valid one-off is created, not reported as a failure");

  const written = (await readdir(units)).sort();
  assert.equal(written.length, 2, `one service and one timer, got ${written}`);
  const service = await readFile(join(units, written.find((n) => n.endsWith(".service"))), "utf-8");
  const timer = await readFile(join(units, written.find((n) => n.endsWith(".timer"))), "utf-8");
  assert.match(service, /Type=oneshot/, "the service is oneshot");
  assert.match(service, /bridges.*notify\.py/, "the reminder is sent by this platform's own entry point");
  assert.match(timer, /OnActiveSec=5m|OnCalendar/, "the trigger is a real time expression");

  process.env.PI_PLATFORM = 'weixin';
  reply.length = 0;
  await schedCommands.get('schedule').handler('once 5m 微信提醒', ctx);
  assert.match(reply.join('\n'), /当前平台不支持定时任务/);
  assert.deepEqual((await readdir(units)).sort(), written, '微信不得创建其他平台的提醒');
  process.env.PI_PLATFORM = 'telegram';

  const payload = async unit => {
    const file = join(process.env.PI_SCHEDULE_DIR, unit.replace(/\.service$/, '.json'));
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    return JSON.parse(await readFile(file, 'utf8'));
  };
  assert.doesNotMatch(service, /提醒我喝水|PI_NOTIFY_CHAT|--chat/);
  const beforePercent = new Set(await readdir(units));
  reply.length = 0;
  await schedCommands.get("schedule").handler("once 5m 涨了 5%n ${HOME} 记得看", ctx);
  const percentUnit = (await readdir(units)).find((n) => !beforePercent.has(n) && n.endsWith(".service"));
  assert.ok(percentUnit, "the percent reminder created a unit");
  const percentService = await readFile(join(units, percentUnit), "utf-8");
  assert.doesNotMatch(percentService, /涨了|HOME/);
  assert.equal((await payload(percentUnit)).text, '涨了 5%n ${HOME} 记得看');
  const beforeChat = new Set(await readdir(units));
  // The address is the platform id (`PI_CHAT_ID`); the session-directory token is
  // set to something else on purpose, so a regression that sends to the token --
  // a digest whenever the id is not token-shaped -- cannot pass unnoticed.
  process.env.PI_CHAT_ID = "7";
  process.env.PI_CHAT_USER = "not-the-address";
  reply.length = 0;
  await schedCommands.get("schedule").handler("once 5m 分给客人的提醒", ctx);
  const chatUnit = (await readdir(units)).find((n) => !beforeChat.has(n) && n.endsWith(".service"));
  assert.ok(chatUnit, "the chat reminder created a unit");
  assert.equal((await payload(chatUnit)).chat, '7');
  assert.equal((await payload(chatUnit)).bot, 'test-bot');
  delete process.env.PI_CHAT_ID;
  delete process.env.PI_CHAT_USER;
  const before = await readdir(units);
  await schedCommands.get('schedule').handler('once 5m 无收件人', ctx);
  assert.deepEqual(await readdir(units), before);
  process.env.PI_CHAT_ID = '42';

  // A daily reminder uses a calendar expression instead of an offset.
  reply.length = 0;
  await schedCommands.get("schedule").handler("daily 09:30 提醒我喝水", ctx);
  assert.match(reply.join("\n"), /已创建定时任务 pi-daily-/, "a daily reminder is created");
  const dailyTimer = await readFile(join(units, (await readdir(units)).find((n) => n.startsWith("pi-daily") && n.endsWith(".timer"))), "utf-8");
  assert.match(dailyTimer, /OnCalendar=\*-\*-\* 09:30/, "the daily time reaches systemd");
  assert.match(dailyTimer, /Persistent=true/, "a missed daily run is not skipped");

  await rm(sched, {recursive: true, force: true});
}

await cleanup();
console.log("session command regression passed");
