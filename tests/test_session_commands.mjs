// Behavioural checks for the four commands /help lists but no test ever ran:
// /new, /sessions, /aimodel, /schedule.
//
// These handlers live in extensions/session-manager.ts and were only ever checked
// for *registration* -- that a handler of the right shape existed. Nothing called
// them, so their argument parsing, their refusal branches and the text they report
// could break without a single test noticing.
//
// The real source is loaded with a stub ExtensionAPI. Copying the handlers here
// would test the copy.
import {mkdtemp, writeFile, rm, mkdir, copyFile, readFile, readdir} from "node:fs/promises";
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

// ---------------------------------------------------------------- /aimodel
// Listing must name the active model and the switch hint, and must not need a
// network probe when the configured endpoints say nothing about the provider.
{
  const out = await run("aimodel", "");
  assert.match(out, /当前模型：ccproxy\/deepseek\/deepseek-v4\.1-flash/, out);
  assert.match(out, /1\. ccproxy\/deepseek\/deepseek-v4\.1-flash/, "lists the first model with its index");
  assert.match(out, /3\. other\/m3（Model Three）/, "a display name is shown when it differs");
  assert.match(out, /\/aimodel <编号> 切换/, "says how to switch");
}
// A non-numeric argument is refused before any model lookup.
{
  const out = await run("aimodel", "abc");
  assert.match(out, /参数无效/, out);
  assert.equal(pi.lastModel, undefined, "an invalid argument must not switch");
}
// An index past the end is refused rather than silently switching to undefined.
{
  const out = await run("aimodel", "99");
  assert.match(out, /编号超出范围/, out);
  assert.equal(pi.lastModel, undefined);
}
// A reachable provider switches and records the choice where the next launch reads it.
{
  pi.setModelResult = true;
  const out = await run("aimodel", "2");
  assert.match(out, /已切换到 ccproxy\/deepseek\/deepseek-v4\.1-pro/, out);
  const stateFile = process.env.PI_MODEL_STATE_FILE;
  assert.equal(await exists(stateFile), true, "the switch must be recorded, or the next launch forgets it");
  const recorded = JSON.parse(await readFile(stateFile, "utf-8"));
  assert.equal(recorded.id ?? recorded.model, "deepseek/deepseek-v4.1-pro", "the switch is recorded for the next launch");
}
// A model without credentials is reported as a failure, not as success.
{
  pi.setModelResult = false;
  const out = await run("aimodel", "1");
  assert.match(out, /切换失败/, out);
  assert.match(out, /认证/, "the reason is named");
}
// An unreachable provider is refused *before* switching: recording a choice that
// cannot answer would fail on the next task instead of here.
{
  const previous = process.env.PI_MODEL_ENDPOINTS;
  process.env.PI_MODEL_ENDPOINTS = JSON.stringify({other: "http://127.0.0.1:1/v1"});
  pi.lastModel = undefined;
  const out = await run("aimodel", "3");
  assert.match(out, /不可用|无法连接/, out);
  assert.equal(pi.lastModel, undefined, "an unreachable provider must not be selected");
  if (previous === undefined) delete process.env.PI_MODEL_ENDPOINTS;
  else process.env.PI_MODEL_ENDPOINTS = previous;
}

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

// ------------------------------------------------------------------- /new
// /new must ask for a replacement session rather than clearing state by hand, and
// the confirmation has to come from the *new* context: the old one is stale once
// the switch happens, so a notice sent through it would be lost.
{
  let received = null;
  const nextUi = [];
  const ctx = context({
    newSession: async ({withSession}) => {
      const next = {ui: {notify: (text) => nextUi.push(text)}};
      received = next;
      await withSession(next);
    },
  });
  const out = await run("new", "", ctx);
  assert.equal(received !== null, true, "a replacement session was requested");
  assert.match(nextUi.join("\n"), /已开始新会话/, "the confirmation comes from the new context");
  assert.match(nextUi.join("\n"), /已开始新会话/, "the new session is acknowledged");
  assert.equal(out.includes("已开始新会话"), false, "the stale context is not used for the confirmation");
}
// A stray argument is refused with the usage line rather than starting a session
// the user did not ask for.
{
  let started = false;
  const ctx = context({newSession: async () => { started = true; }});
  const out = await run("new", "oops", ctx);
  assert.match(out, /用法：\/new/, out);
  assert.equal(started, false, "a bad argument must not create a session");
}
// A failure is reported, not swallowed: the user must know the session did not change.
{
  const ctx = context({newSession: async () => { throw new Error("disk full"); }});
  const out = await run("new", "", ctx);
  assert.match(out, /新建会话失败/, out);
  assert.match(out, /disk full/, "the reason reaches the user");
}

// --------------------------------------------------------------- /sessions
// The listing is the only way to find a past conversation on disk.
{
  const sessions = join(dir, "sessions");
  await mkdir(sessions, {recursive: true});
  const current = join(sessions, "current.jsonl");
  await writeFile(current, "{}\n");
  await writeFile(join(sessions, "older.jsonl"), "{}\n");
  const ctx = context({sessionManager: {getSessionFile: () => current}});
  const out = await run("sessions", "", ctx);
  assert.match(out, /current\.jsonl/, "the current session is listed");
  assert.match(out, /\[当前\]/, "and is marked as current");
  assert.match(out, /older\.jsonl/, "other sessions in the directory are listed");
  assert.match(out, /\dB/, "the size is shown");
}
// help explains what can be done, and says plainly what cannot yet.
{
  const helpDir = join(dir, "sessions-help");
  await mkdir(helpDir, {recursive: true});
  const file = join(helpDir, "x.jsonl");
  await writeFile(file, "{}\n");
  const ctx = context({sessionManager: {getSessionFile: () => file}});
  const out = await run("sessions", "help", ctx);
  assert.match(out, /\/sessions list/, out);
  assert.match(out, /暂不可用/, "an unimplemented action is stated, not hidden");
}
// A session with no file on disk says so instead of guessing a directory.
{
  const ctx = context({sessionManager: {getSessionFile: () => null}});
  assert.match(await run("sessions", "", ctx), /没有持久化文件/);
}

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
