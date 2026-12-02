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
process.env.PI_MEMORY_FILE = memoryFile;

const commands = new Map();
const notices = [];
const pi = {on() {}, registerCommand(name, def) { commands.set(name, def); }};
const extension = await import(modulePath);
extension.default(pi);

const ctx = {ui: {notify: (text) => notices.push(text)}, model: null, modelRegistry: {}};
async function run(command, args) {
  notices.length = 0;
  await commands.get(command).handler(args, ctx);
  return notices.join("\n");
}
const write = (memories) => writeFile(memoryFile, JSON.stringify(memories, null, 2) + "\n");
const ids = async () => JSON.parse(await readFile(memoryFile, "utf-8")).map((m) => m.id);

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

await rm(dir, {recursive: true, force: true});
if (failures) { console.log(`\n${failures} memory command check(s) failed`); process.exit(1); }
console.log(`\nall memory command checks passed`);
