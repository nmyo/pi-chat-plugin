// Behavioural checks for /remember, /memory and /forget.
//
// The handlers live in a TypeScript extension, so this loads the real source as
// an ES module (Node strips the types) with a stub ExtensionAPI that records
// what the commands report. Copying the handlers here would test the copy.
import {mkdtemp, writeFile, readFile, rm, copyFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import assert from "node:assert/strict";

const ROOT = new URL("..", import.meta.url).pathname;
const dir = await mkdtemp(join(tmpdir(), "memcmd-"));
const memoryFile = join(dir, "memory.json");
// A .mts copy loads as ESM even though the package itself has no "type": "module".
const modulePath = join(dir, "session-manager.mts");
await copyFile(join(ROOT, "extensions/session-manager.ts"), modulePath);
await copyFile(join(ROOT, "extensions/memory.ts"), join(dir, "memory.ts"));
process.env.PI_MEMORY_FILE = memoryFile;

const commands = new Map();
const hooks = new Map();
const notices = [];
const pi = {on(name, fn) { hooks.set(name, fn); }, registerCommand(name, def) { commands.set(name, def); }};
const extension = await import(modulePath);
extension.default(pi);

const ctx = {ui: {notify: (text) => notices.push(text)}, model: {provider: "test", id: "test-model"}, modelRegistry: {}, logger: {warn() {}}};
async function run(command, args) {
  notices.length = 0;
  await commands.get(command).handler(args, ctx);
  return notices.join("\n");
}
const write = (memories) => writeFile(memoryFile, JSON.stringify(memories, null, 2) + "\n");
const ids = async () => JSON.parse(await readFile(memoryFile, "utf-8")).map((m) => m.id);
const raw = () => readFile(memoryFile, "utf-8");
// Stands in for the model: compaction is the one place that calls out, and the
// checks decide what it answers without any network.
let modelReply = () => "";
let modelCalls = 0;
let modelFails = false;
ctx.modelRegistry = {
  complete: async () => {
    modelCalls++;
    if (modelFails) throw new Error("model unavailable");
    const text = await modelReply();
    return {stopReason: "stop", content: [{type: "text", text}]};
  },
};

// Drives the real before_agent_start hook and returns what would reach the model.
async function inject() {
  return hooks.get("before_agent_start")({systemPrompt: "BASE"}, ctx);
}

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (e) { failures++; console.log(`FAIL ${name}\n     ${e.message}`); }
}

const sample = () => [
  {id: "aaa111", text: "记忆一", at: ""},
  {id: "bbb222", text: "记忆二", at: ""},
  {id: "ccc333", text: "记忆三", at: ""},
];

await check("/forget 接受列表编号", async () => {
  await write(sample());
  assert.match(await run("forget", "1"), /已删除 1 条记忆，剩余 2 条/);
  assert.deepEqual(await ids(), ["bbb222", "ccc333"]);
});

await check("/forget 接受 [id]", async () => {
  await write(sample());
  assert.match(await run("forget", "ccc333"), /已删除 1 条记忆/);
  assert.deepEqual(await ids(), ["aaa111", "bbb222"]);
});

await check("/forget 一次删除多个（编号与 id 混用）", async () => {
  await write(sample());
  assert.match(await run("forget", "1 ccc333"), /已删除 2 条记忆，剩余 1 条/);
  assert.deepEqual(await ids(), ["bbb222"]);
});

await check("/forget 遇到未知项时不删除任何记忆", async () => {
  await write(sample());
  assert.match(await run("forget", "1 nope"), /找不到：nope/);
  assert.deepEqual(await ids(), ["aaa111", "bbb222", "ccc333"]);
});

await check("/forget 越界编号报告为找不到", async () => {
  await write(sample());
  assert.match(await run("forget", "9"), /找不到：9/);
  assert.deepEqual(await ids(), ["aaa111", "bbb222", "ccc333"]);
});

await check("/remember 满 200 条时拒绝而不是丢弃最旧的", async () => {
  const full = Array.from({length: 200}, (_, i) => ({id: "id" + i, text: "记忆" + i, at: ""}));
  await write(full);
  assert.match(await run("remember", "第 201 条"), /记忆已满（200 条）/);
  const after = JSON.parse(await readFile(memoryFile, "utf-8"));
  assert.equal(after.length, 200);
  assert.equal(after[0].text, "记忆0");
});

await check("/remember 已满时对重复内容仍报重复", async () => {
  const full = Array.from({length: 200}, (_, i) => ({id: "id" + i, text: "记忆" + i, at: ""}));
  await write(full);
  assert.match(await run("remember", "记忆0"), /已在记忆中/);
});

await check("/remember 删除一条后可以再保存", async () => {
  const full = Array.from({length: 200}, (_, i) => ({id: "id" + i, text: "记忆" + i, at: ""}));
  await write(full);
  await run("forget", "1");
  assert.match(await run("remember", "第 201 条"), /已记住（共 200 条）/);
  const after = JSON.parse(await readFile(memoryFile, "utf-8"));
  assert.equal(after[after.length - 1].text, "第 201 条");
});

await check("/remember 去重相同文本", async () => {
  await write([]);
  await run("remember", "同一句");
  assert.match(await run("remember", "同一句"), /已在记忆中/);
  assert.equal((await ids()).length, 1);
});

await check("/remember 拒绝超长内容", async () => {
  await write([]);
  assert.match(await run("remember", "字".repeat(501)), /内容过长/);
  assert.equal((await ids()).length, 0);
});

await check("记忆文件权限为 0600", async () => {
  await write([]);
  await run("remember", "触发一次写入");
  const {stat} = await import("node:fs/promises");
  assert.equal((await stat(memoryFile)).mode & 0o777, 0o600);
});


await check("/memory 在文件损坏时报错，而不是说没有记忆", async () => {
  await writeFile(memoryFile, "{ this is not json");
  const out = await run("memory", "");
  assert.doesNotMatch(out, /还没有保存任何记忆/);
  assert.match(out, /无法读取|损坏/);
});

await check("/remember 在文件损坏时拒绝写入，保留原文件", async () => {
  const broken = "{ this is not json";
  await writeFile(memoryFile, broken);
  const out = await run("remember", "新内容");
  assert.match(out, /无法读取|损坏/);
  assert.equal(await raw(), broken);
});

await check("/forget 在文件损坏时拒绝", async () => {
  const broken = "{ this is not json";
  await writeFile(memoryFile, broken);
  const out = await run("forget", "1");
  assert.match(out, /无法读取|损坏/);
  assert.equal(await raw(), broken);
});

await check("文件不存在时 /memory 仍报没有记忆（不是错误）", async () => {
  await rm(memoryFile, {force: true});
  const out = await run("memory", "");
  assert.match(out, /还没有保存任何记忆/);
});

await check("顶层不是数组时按损坏处理", async () => {
  await writeFile(memoryFile, JSON.stringify({memories: [{id: "a", text: "被包住"}]}));
  const out = await run("memory", "");
  assert.match(out, /无法读取|损坏|格式/);
});

await check("损坏时不注入任何记忆，并提醒一次", async () => {
  await writeFile(memoryFile, "{ this is not json");
  notices.length = 0;
  const result = await inject();
  assert.doesNotMatch(result.systemPrompt, /长期记忆/);
  assert.match(notices.join("\n"), /无法读取|损坏/);
});

await check("同一损坏只提醒一次", async () => {
  await writeFile(memoryFile, "[{\"id\": \"a\", \"text\": }");
  notices.length = 0;
  await inject();
  await inject();
  await inject();
  const warnings = notices.filter((n) => /无法读取|损坏/.test(n));
  assert.equal(warnings.length, 1);
});

await check("换成另一种损坏会再提醒", async () => {
  await writeFile(memoryFile, JSON.stringify({memories: []}));
  notices.length = 0;
  await inject();
  const warnings = notices.filter((n) => /无法读取|损坏/.test(n));
  assert.equal(warnings.length, 1);
});

await check("报错信息不暴露记忆文件路径", async () => {
  await writeFile(memoryFile, "{ this is not json");
  for (const [command, args] of [["memory", ""], ["remember", "内容"], ["forget", "1"]]) {
    const out = await run(command, args);
    assert.match(out, /无法读取/);
    assert.doesNotMatch(out, /memory\.json/);
    assert.doesNotMatch(out, new RegExp(dir.replace(/[/.]/g, "\\$&")));
  }
});

await check("注入时的提醒也不暴露路径", async () => {
  await writeFile(memoryFile, "{ another unreadable payload");
  notices.length = 0;
  await inject();
  const warning = notices.join("\n");
  assert.match(warning, /无法读取/);
  assert.doesNotMatch(warning, /memory\.json/);
  assert.doesNotMatch(warning, new RegExp(dir.replace(/[/.]/g, "\\$&")));
});

await check("/remember 超过上限时调用模型压缩，而不是拒绝", async () => {
  const many = Array.from({length: 200}, (_, i) => ({id: `m${i}`, text: `记忆第${i}条`, at: ""}));
  await write(many);
  // The model groups the 200 lines into 4 merged facts.
  modelReply = () => JSON.stringify([
    {text: "合并事实一"}, {text: "合并事实二"}, {text: "合并事实三"}, {text: "合并事实四"},
  ]);
  modelCalls = 0;
  const out = await run("remember", "新的一条");
  assert.match(out, /已整理|已压缩/);
  assert.equal(modelCalls, 1);
  const saved = JSON.parse(await raw());
  // 200 merged into 4, plus the new one.
  assert.equal(saved.length, 5);
  assert.ok(saved.some((m) => m.text === "新的一条"));
  assert.ok(!saved.some((m) => m.text === "记忆第5条"));
});

await check("压缩后的条目有新 id，仍可 /forget", async () => {
  const out = await run("memory", "");
  assert.match(out, /合并事实一/);
  const firstId = JSON.parse(await raw())[0].id;
  assert.ok(firstId);
  assert.match(await run("forget", firstId), /已删除 1 条/);
});

await check("模型调用失败时不丢记忆，保持原样并报错", async () => {
  const many = Array.from({length: 200}, (_, i) => ({id: `k${i}`, text: `原有${i}`, at: ""}));
  await write(many);
  modelFails = true;
  const out = await run("remember", "不该被保存");
  modelFails = false;
  assert.match(out, /整理失败|压缩失败/);
  const saved = JSON.parse(await raw());
  assert.equal(saved.length, 200);
  assert.ok(!saved.some((m) => m.text === "不该被保存"));
});

await check("模型返回的不是合法列表时按失败处理", async () => {
  const many = Array.from({length: 200}, (_, i) => ({id: `z${i}`, text: `原有${i}`, at: ""}));
  await write(many);
  modelReply = () => "抱歉，我无法完成。";
  const out = await run("remember", "不该被保存");
  assert.match(out, /整理失败|压缩失败/);
  assert.equal(JSON.parse(await raw()).length, 200);
});

await check("压缩结果为空时按失败处理，不抹掉记忆", async () => {
  const many = Array.from({length: 200}, (_, i) => ({id: `y${i}`, text: `原有${i}`, at: ""}));
  await write(many);
  modelReply = () => "[]";
  const out = await run("remember", "不该被保存");
  assert.match(out, /整理失败|压缩失败/);
  assert.equal(JSON.parse(await raw()).length, 200);
});

await check("压缩后条目仍受单条字数上限约束", async () => {
  const many = Array.from({length: 200}, (_, i) => ({id: `x${i}`, text: `原有${i}`, at: ""}));
  await write(many);
  modelReply = () => JSON.stringify([{text: "长".repeat(900)}, {text: "短"}]);
  await run("remember", "新内容");
  const saved = JSON.parse(await raw());
  assert.ok(saved.every((m) => m.text.length <= 500));
  assert.equal(saved.length, 3);
});

await check("未到上限时不调用模型", async () => {
  await write(sample());
  modelCalls = 0;
  await run("remember", "再来一条");
  assert.equal(modelCalls, 0);
});

await check("模型返回空数组时提示是模型没给出内容，而非稍后重试", async () => {
  const many = Array.from({length: 200}, (_, i) => ({id: `e${i}`, text: `原有${i}`, at: ""}));
  await write(many);
  modelReply = () => "[]";
  const out = await run("remember", "不该被保存");
  assert.match(out, /没有给出|无法整理/);
  assert.doesNotMatch(out, /稍后重试/);
  assert.equal(JSON.parse(await raw()).length, 200);
});

await check("模型调用抛错时提示稍后重试", async () => {
  const many = Array.from({length: 200}, (_, i) => ({id: `f${i}`, text: `原有${i}`, at: ""}));
  await write(many);
  modelFails = true;
  const out = await run("remember", "不该被保存");
  modelFails = false;
  assert.match(out, /稍后重试/);
  assert.equal(JSON.parse(await raw()).length, 200);
});

// Two platforms are separate processes sharing one memory file, so the same
// read-modify-write can interleave. These drive two independent extensions
// (separate module instances, same file) to reproduce it.
const dirA = await mkdtemp(join(tmpdir(), "memA-"));
const dirB = await mkdtemp(join(tmpdir(), "memB-"));
const modA = join(dirA, "session-manager.mts");
const modB = join(dirB, "session-manager.mts");
await copyFile(join(ROOT, "extensions/session-manager.ts"), modA);
await copyFile(join(ROOT, "extensions/memory.ts"), join(dirA, "memory.ts"));
await copyFile(join(ROOT, "extensions/session-manager.ts"), modB);
await copyFile(join(ROOT, "extensions/memory.ts"), join(dirB, "memory.ts"));

async function loadExtension(modulePath, notify) {
  const commands = new Map();
  const hooks = new Map();
  const stub = {on(n, f) { hooks.set(n, f); }, registerCommand(n, d) { commands.set(n, d); }};
  process.env.PI_MEMORY_FILE = memoryFile;
  (await import(modulePath)).default(stub);
  const context = {
    ui: {notify}, model: {provider: "test", id: "test-model"},
    modelRegistry: ctx.modelRegistry, logger: {warn() {}},
  };
  return {commands, hooks, context};
}

const noticesA = [];
const noticesB = [];
const A = await loadExtension(modA, (t) => noticesA.push(t));
const B = await loadExtension(modB, (t) => noticesB.push(t));

await check("两个平台同时 /remember 都保留", async () => {
  await write([]);
  await Promise.all([
    A.commands.get("remember").handler("来自 Telegram 的记忆", A.context),
    B.commands.get("remember").handler("来自 QQ 的记忆", B.context),
  ]);
  const texts = JSON.parse(await raw()).map((m) => m.text);
  assert.ok(texts.includes("来自 Telegram 的记忆"), `Telegram 的丢了：${texts}`);
  assert.ok(texts.includes("来自 QQ 的记忆"), `QQ 的丢了：${texts}`);
});

await check("两边同时删不同条目，两个删除都生效", async () => {
  await write([{id: "keep01", text: "留下", at: ""}, {id: "del001", text: "甲", at: ""}, {id: "del002", text: "乙", at: ""}]);
  await Promise.all([
    A.commands.get("forget").handler("del001", A.context),
    B.commands.get("forget").handler("del002", B.context),
  ]);
  assert.deepEqual((await ids()).sort(), ["keep01"]);
});

await check("一边压缩期间另一边的写入不丢", async () => {
  const many = Array.from({length: 200}, (_, i) => ({id: `w${i}`, text: `原有${i}`, at: ""}));
  await write(many);
  // Pause compaction for a while so the other platform can save mid-way.
  modelReply = async () => {
    await new Promise((r) => setTimeout(r, 60));
    return JSON.stringify([{text: "整理后的事实"}]);
  };
  const compacting = A.commands.get("remember").handler("压缩同时写入", A.context);
  await new Promise((r) => setTimeout(r, 20));
  await B.commands.get("remember").handler("另一平台同时写入", B.context);
  await compacting;
  const texts = JSON.parse(await raw()).map((m) => m.text);
  assert.ok(texts.includes("整理后的事实") || texts.includes("压缩同时写入"), `压缩结果丢了：${texts}`);
  assert.ok(texts.includes("另一平台同时写入"), `并发写入丢了：${texts}`);
});

await check("压缩期间文件被外部改动时基于新内容重做，两边都保留", async () => {
  const many = Array.from({length: 200}, (_, i) => ({id: `x${i}`, text: `原有${i}`, at: ""}));
  await write(many);
  modelReply = async () => {
    await new Promise((r) => setTimeout(r, 60));
    return JSON.stringify([{text: "压缩结果"}]);
  };
  const pending = run("remember", "触发压缩");
  await new Promise((r) => setTimeout(r, 20));
  // Something else replaced the file while the model was thinking.
  await write([{id: "other1", text: "外部写入", at: ""}]);
  const out = await pending;
  const texts = JSON.parse(await raw()).map((m) => m.text);
  assert.ok(texts.includes("外部写入"), `外部写入被覆盖：${texts}`);
  // The plan was recomputed from the fresh list, which is no longer over the
  // cap, so the save is a plain append rather than a stale compaction.
  assert.ok(texts.includes("触发压缩"), `用户要存的丢了：${texts}`);
  assert.match(out, /已记住/);
});

await check("写入后不留临时文件", async () => {
  await write([]);
  await run("remember", "检查临时文件");
  const {readdir} = await import("node:fs/promises");
  const leftovers = (await readdir(dir)).filter((f) => f.startsWith("memory.json."));
  assert.deepEqual(leftovers, []);
});

await check("写入不会把已有内容写成半个 JSON", async () => {
  await write([{id: "keep1", text: "原有内容", at: ""}]);
  await run("remember", "追加内容");
  const parsed = JSON.parse(await raw());
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].text, "原有内容");
});

await check("正常记忆仍会注入", async () => {
  await write([{id: "ok0001", text: "应该被注入", at: ""}]);
  const result = await inject();
  assert.match(result.systemPrompt, /长期记忆/);
  assert.match(result.systemPrompt, /应该被注入/);
});

await rm(dir, {recursive: true, force: true});
if (failures) { console.log(`\n${failures} memory command check(s) failed`); process.exit(1); }
console.log(`\nall memory command checks passed`);
