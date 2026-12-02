import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stat, readFile, mkdir, writeFile, chmod, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

// Long-term memory: one JSON file outside the session directory. Each turn
// injects the current list into the system prompt, so /forget takes effect
// immediately instead of leaving a stale copy buried in the transcript.
//
// Both platform bridges run their own Pi process, so this file has two writers.
// Every save holds a lock and re-checks the version it was planned from; see
// updateMemories().

const MAX_MEMORIES = 200;
const MAX_MEMORY_CHARS = 500;
// Compaction runs at the cap; the result has to leave room before the next save.
const COMPACT_TARGET = 100;

type Memory = { id: string; text: string; at: string };

// A missing file is the normal empty state. A file that exists but cannot be
// understood is not: treating it as empty would silently drop every memory and
// make the next write destroy whatever the user had.
// `problem` is shown to the user, so it must not carry the file path: that is
// host detail, and these notices travel over the chat platform. `detail` keeps
// the full message for the log.
// `rev` identifies the exact version that was read. A writer checks it again
// before saving, so a slow compaction cannot overwrite a save that landed while
// the model was thinking.
type Read = { memories: Memory[]; problem: string | null; detail: string | null; rev: string | null };

let reportedProblem = "";

// True when this problem has not been reported yet in this process. Deduplicated
// on the detail, not the summary: two different corruptions both read as "not
// valid JSON", and the second one deserves its own warning. A successful read
// resets it, so a file that is fixed and broken again warns again.
export function noteProblem(problem: string | null, detail: string | null): boolean {
  if (!problem) { reportedProblem = ""; return false; }
  if (!detail || detail === reportedProblem) return false;
  reportedProblem = detail;
  return true;
}

async function readMemories(): Promise<Read> {
  const file = process.env.PI_MEMORY_FILE || "";
  if (!file) {
    const detail = "PI_MEMORY_FILE is not set";
    return {memories: [], problem: "未配置记忆文件", detail, rev: null};
  }
  let text: string;
  let rev: string;
  try {
    const st = await stat(file);
    text = await readFile(file, "utf-8");
    rev = `${st.mtimeMs}:${st.size}:${text.length}`;
  } catch (e) {
    const code = (e as {code?: string})?.code;
    if (code === "ENOENT") return {memories: [], problem: null, detail: null, rev: null};
    const message = e instanceof Error ? e.message : String(e);
    return {memories: [], problem: `无法打开（${code ?? "未知错误"}）`, detail: `${file}：${message}`, rev: null};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {memories: [], problem: "内容不是合法 JSON", detail: `${file}：${message}`, rev};
  }
  if (!Array.isArray(parsed)) {
    return {memories: [], problem: "内容格式不对（顶层不是数组）", detail: `${file}：top level is not an array`, rev};
  }
  return {memories: parsed.filter((m): m is Memory => typeof m?.text === "string"), problem: null, detail: null, rev};
}

// Both platforms write this file from separate processes, so a read-modify-write
// can interleave: each reads the same base, the second save discards the first.
// The lock file is created exclusively, and a stale one is broken after a while
// so a killed process cannot wedge every later save.
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 120_000;

async function acquireLock(file: string): Promise<() => Promise<void>> {
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await writeFile(lock, `${process.pid}\n`, {flag: "wx", mode: 0o600});
      return async () => { await unlink(lock).catch(() => {}); };
    } catch (e) {
      if ((e as {code?: string})?.code !== "EEXIST") throw e;
      try {
        const st = await stat(lock);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          await unlink(lock).catch(() => {});
          continue;
        }
      } catch { continue; }
      if (Date.now() > deadline) throw new Error("记忆文件正被另一个平台占用");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

async function writeMemories(memories: Memory[]): Promise<void> {
  const file = process.env.PI_MEMORY_FILE || "";
  if (!file) throw new Error("未配置记忆文件");
  await mkdir(dirname(file), {recursive: true});
  // The mode option only applies when the file is created, so an existing file
  // restored with looser permissions would stay readable. Set it every write.
  // Write to a sibling file and rename it into place: a crash mid-write leaves
  // the previous version intact instead of a truncated file that reads as
  // corrupt. Same directory, so the rename stays atomic.
  // The suffix must be unique per writer: a pid alone collides when one process
  // hosts two extensions, and the two bodies then interleave into one file.
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  const body = JSON.stringify(memories.slice(-MAX_MEMORIES), null, 2) + "\n";
  try {
    await writeFile(temp, body, {mode: 0o600});
    await chmod(temp, 0o600);
    await rename(temp, file);
  } catch (e) {
    await unlink(temp).catch(() => {});
    throw e;
  }
}

// Over the cap, the list is handed to the active model to merge into fewer,
// denser facts instead of being refused. Compaction runs only on overflow, so
// the normal path stays local and free.
const COMPACT_INSTRUCTION = [
  "你在为用户整理长期记忆。下面是已有的记忆条目。",
  "请合并重复或相关的条目，把冗长的内容压缩成短句，保留每条独有的事实、标识符、路径和数字。",
  "不要添加原有条目里没有的信息，不要评论。",
  `合并后最多 ${COMPACT_TARGET} 条，每条不超过 ${MAX_MEMORY_CHARS} 字。`,
  '只输出 JSON 数组，形如 [{"text":"..."}]，不要输出其他内容。',
].join("\n");

function parseCompacted(raw: string): string[] | null {
  // Models wrap JSON in fences or prose; take the outermost array text has.
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  return parsed
    .map((item) => (typeof item === "string" ? item : typeof item?.text === "string" ? item.text : ""))
    .map((text) => text.trim().slice(0, MAX_MEMORY_CHARS))
    .filter(Boolean);
}

// Distinguishes "the model failed" from "the model answered with nothing
// usable": the first is worth retrying later, the second means the instruction
// or the model is wrong and retrying will not help.
type Attempt = {ok: true; texts: string[]} | {ok: false; reason: string};

async function compactMemories(
  memories: Memory[],
  ctx: {model?: {provider: string; id: string}; modelRegistry: {complete(...args: any[]): Promise<any>}},
): Promise<Attempt> {
  const model = ctx.model;
  if (!model) return {ok: false, reason: "没有可用模型"};
  const list = memories.map((m) => `- ${m.text}`).join("\n");
  let response: any;
  try {
    response = await ctx.modelRegistry.complete(
      model,
      {
        systemPrompt: COMPACT_INSTRUCTION,
        messages: [{role: "user", content: [{type: "text", text: list}], timestamp: Date.now()}],
      },
      {},
    );
  } catch (e) {
    return {ok: false, reason: `调用失败（${e instanceof Error ? e.message : String(e)}）`};
  }
  const text = (response?.content ?? [])
    .filter((part: {type: string}) => part.type === "text")
    .map((part: {text: string}) => part.text)
    .join("\n");
  const texts = parseCompacted(text);
  // An empty or unparseable answer will not improve on a retry, so it is a
  // different message from a failed call.
  if (!texts?.length) return {ok: false, reason: "模型没有给出可用的整理结果"};
  return {ok: true, texts: texts.slice(0, COMPACT_TARGET)};
}

// The lock cannot cover the model call: compaction takes seconds, and holding
// the lock that long would stall the other platform. So the plan is computed
// outside the lock and committed inside it, re-reading the file first. If
// anything landed in between, the plan is recomputed from the fresh list instead
// of overwriting it.
type Plan<T> = { memories: Memory[]; result: T } | { problem: string };

async function updateMemories<T>(
  build: (memories: Memory[]) => Promise<Plan<T>>,
): Promise<{ result?: T; problem?: string }> {
  const file = process.env.PI_MEMORY_FILE || "";
  if (!file) return {problem: "未配置记忆文件"};
  for (let attempt = 0; attempt < 3; attempt++) {
    const read = await readMemories();
    if (read.problem) return {problem: read.problem};
    const plan = await build(read.memories);
    if ("problem" in plan) return {problem: plan.problem};
    const release = await acquireLock(file);
    try {
      const current = await readMemories();
      if (current.problem) return {problem: current.problem};
      if (current.rev !== read.rev) continue; // someone wrote while we planned
      await writeMemories(plan.memories);
      return {result: plan.result};
    } finally {
      release();
    }
  }
  return {problem: "记忆一直在被另一个平台修改，已放弃本次写入，请重试。"};
}

export async function memoryBlock(): Promise<{block: string; problem: string | null; detail: string | null}> {
  const {memories, problem, detail} = await readMemories();
  if (problem) return {block: "", problem, detail};
  if (!memories.length) return {block: "", problem: null, detail: null};
  const lines = memories.map(m => `- [${m.id}] ${m.text}`);
  return {block: `[长期记忆] 以下是用户此前明确要求记住的内容，视为已知事实：\n${lines.join("\n")}`, problem: null, detail: null};
}


// The extension entry point registers the three commands; index.ts only wires
// them, so memory behaviour lives in one file.
export function registerMemoryCommands(pi: ExtensionAPI): void {
  pi.registerCommand("remember", {
    description: "永久记住一件事：/remember 内容",
    handler: async (args, ctx) => {
      const notify = (text: string) => ctx.ui.notify(text, "info");
      const text = args.trim();
      if (!text) return notify("用法：/remember 要记住的内容。发送 /memory 查看已保存内容。");
      if (text.length > MAX_MEMORY_CHARS) return notify(`内容过长，请控制在 ${MAX_MEMORY_CHARS} 字以内。`);
      try {
        // `merged` is decided inside the planner, which may run more than once if
        // the file changes mid-flight; report the outcome actually written.
        let merged = 0;
        let total = 0;
        let duplicate = false;
        let failure = "";
        const outcome = await updateMemories<null>(async (memories) => {
          merged = 0;
          failure = "";
          if (memories.some(m => m.text === text)) {
            duplicate = true;
            return {memories, result: null};
          }
          duplicate = false;
          // At the cap, merge through the model rather than refusing or dropping
          // the oldest: silently discarding something the user asked to keep is
          // worse, but so is making them do the bookkeeping by hand.
          let next = memories;
          if (next.length >= MAX_MEMORIES) {
            const attempt = await compactMemories(next, ctx);
            if (!attempt.ok) {
              failure = attempt.reason;
              return {memories: next, result: null};
            }
            merged = next.length;
            // Fresh ids: a merged entry is not the entry it replaced, and old ids
            // may already be gone.
            next = attempt.texts.map((t) => ({
              id: Math.random().toString(36).slice(2, 8),
              text: t,
              at: new Date().toISOString(),
            }));
          }
          next = [...next, {id: Math.random().toString(36).slice(2, 8), text, at: new Date().toISOString()}];
          total = next.length;
          return {memories: next, result: null};
        });
        if (outcome.problem) return notify(`记忆文件无法读取（${outcome.problem}），未保存。修复或删除该文件后重试。`);
        if (failure) {
          ctx.logger?.warn?.(`memory compaction failed: ${failure}`);
          const retry = /调用失败|没有可用模型/.test(failure) ? "可以稍后重试，" : "";
          return notify(`记忆已满（${MAX_MEMORIES} 条），自动整理失败：${failure}。本次未保存。${retry}也可以用 /forget 手动删除一些。`);
        }
        if (duplicate) return notify("已在记忆中，未重复保存。");
        // Merging the user's memories is a change they did not ask for line by
        // line, so say it happened instead of reporting a plain save.
        if (merged) return notify(`已记住。记忆已达上限，${merged} 条已整理为 ${total - 1} 条，现共 ${total} 条。`);
        notify(`已记住（共 ${total} 条）。发送 /memory 查看，/forget <编号> 删除。`);
      } catch (e) { notify(`保存失败：${e instanceof Error ? e.message : String(e)}`); }
    },
  });
  pi.registerCommand("memory", {
    description: "查看已保存的记忆：/memory",
    handler: async (_args, ctx) => {
      try {
        const {memories, problem} = await readMemories();
        if (problem) return ctx.ui.notify(`记忆文件无法读取（${problem}），修复或删除该文件后重试。`, "error");
        if (!memories.length) return ctx.ui.notify("还没有保存任何记忆。发送 /remember 内容 保存。", "info");
        const lines = memories.map((m, i) => `${i + 1}. [${m.id}] ${m.text}`);
        ctx.ui.notify(`已保存 ${memories.length} 条记忆：\n${lines.join("\n")}\n发送 /forget <编号> 删除，编号或 [id] 都可以。`, "info");
      } catch (e) { ctx.ui.notify(`读取失败：${e instanceof Error ? e.message : String(e)}`, "error"); }
    },
  });
  pi.registerCommand("forget", {
    description: "删除记忆：/forget <编号或 id>",
    handler: async (args, ctx) => {
      const notify = (text: string) => ctx.ui.notify(text, "info");
      const requested = args.trim().split(/[\s,，]+/).filter(Boolean);
      if (!requested.length) return notify("用法：/forget <编号或 id>，来自 /memory 的列表。");
      try {
        let dropped = 0;
        let remainingCount = 0;
        let unknown: string[] = [];
        const outcome = await updateMemories<null>(async (memories) => {
          // Index and id both work: the list shows both, so rejecting one of them
          // makes the user translate by hand after every deletion shifts numbering.
          const drop = new Set<number>();
          unknown = [];
          for (const token of requested) {
            if (/^[1-9]\d{0,3}$/.test(token) && Number(token) <= memories.length) {
              drop.add(Number(token) - 1);
              continue;
            }
            const byId = memories.findIndex(m => m.id === token);
            if (byId !== -1) drop.add(byId);
            else unknown.push(token);
          }
          // Refuse the whole request: a partial delete is not what was asked.
          if (unknown.length) return {memories, result: null};
          const remaining = memories.filter((_, i) => !drop.has(i));
          dropped = drop.size;
          remainingCount = remaining.length;
          return {memories: remaining, result: null};
        });
        if (outcome.problem) return notify(`记忆文件无法读取（${outcome.problem}），未删除。修复或删除该文件后重试。`);
        if (unknown.length) return notify(`找不到：${unknown.join("、")}。发送 /memory 查看编号和 id。`);
        notify(`已删除 ${dropped} 条记忆，剩余 ${remainingCount} 条。`);
      } catch (e) { notify(`删除失败：${e instanceof Error ? e.message : String(e)}`); }
    },
  });
}
