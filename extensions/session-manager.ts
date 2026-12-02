import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readdir, lstat, stat, readFile, mkdir, writeFile, chmod, rename, unlink, access } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { dirname, join, resolve, basename } from "node:path";
import { connect } from "node:net";

const execFileAsync = promisify(execFile);

// A switch only records the choice locally. Probe the provider endpoint first so
// an unreachable service is reported as unavailable instead of "switched".
function configuredEndpoints(): Record<string, string> {
  // The bridge passes known provider endpoints; a provider without one is not probed.
  try { return JSON.parse(process.env.PI_MODEL_ENDPOINTS || '{}') as Record<string, string>; } catch { return {}; }
}

async function probeProvider(ctx: { modelRegistry: { getProviderAuth(id: string): Promise<{ baseUrl?: string } | undefined> } }, providerId: string): Promise<boolean> {
  const endpoints = configuredEndpoints();
  let baseUrl: string | undefined = endpoints[providerId];
  if (!baseUrl) {
    try { baseUrl = (await ctx.modelRegistry.getProviderAuth(providerId))?.baseUrl; } catch { return true; }
  }
  // Only probe endpoints the bridge explicitly configured; built-in providers are trusted.
  if (!baseUrl || !endpoints[providerId]) return true;
  try {
    const { hostname, port } = new URL(baseUrl);
    await new Promise<void>((resolve, reject) => {
      const socket = connect({ host: hostname, port: Number(port || (baseUrl.startsWith('https:') ? 443 : 80)) });
      const done = (error?: Error) => { socket.destroy(); error ? reject(error) : resolve(); };
      socket.setTimeout(5000, () => done(new Error('timeout')));
      socket.once('connect', () => done());
      socket.once('error', done);
    });
    return true;
  } catch { return false; }
}

// Scheduling reuses the bridge that received the message: the job only runs the
// platform's own send entry point, never a second implementation.
// The launcher passes PI_SCHEDULE_DIR and PI_BRIDGE_ROOT, so the layout is not
// baked into the published extension.
const SCHEDULE_DIR = process.env.PI_SCHEDULE_DIR || "/var/lib/pi-chat-bridge/schedule";
const BRIDGE_ROOT = process.env.PI_BRIDGE_ROOT || ".";
const PYTHON = process.env.PI_PYTHON || "/usr/bin/python3";
const NODE = process.env.PI_NODE || "node";
// Each platform uses its own bridge entry point; no side implementation exists.
const PLATFORM_SENDER: Record<string, {file: string; args: string}> = {
  telegram: {file: `${BRIDGE_ROOT}/bridges/notify.py`, args: PYTHON},
  qq: {file: `${BRIDGE_ROOT}/bridges/qq.js`, args: NODE},
};

function schedulePlatform(): string {
  return process.env.PI_PLATFORM === "qq" ? "qq" : "telegram";
}

function parseDelay(value: string): number | undefined {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
  if (!match || (!match[1] && !match[2] && !match[3])) return undefined;
  const [h, m, s] = [Number(match[1] || 0), Number(match[2] || 0), Number(match[3] || 0)];
  const total = ((h * 60 + m) * 60 + s) * 1000;
  return total > 0 && total <= 30 * 24 * 3600_000 ? total : undefined;
}

async function createSchedule(kind: "once" | "daily", when: string, text: string): Promise<{ok: boolean; message: string}> {
  const platform = schedulePlatform();
  const sender = PLATFORM_SENDER[platform];
  if (!sender) return {ok: false, message: "当前平台不支持定时任务。"};
  try { await access(sender.file); } catch { return {ok: false, message: "当前平台缺少发送入口，无法创建定时任务。"}; }
  if (!text.trim()) return {ok: false, message: "定时内容不能为空。"};
  const name = `pi-${kind}-${Date.now()}`;
  const unitDir = "/etc/systemd/system";
  const service = [
    "[Unit]", `Description=Pi scheduled ${kind} message`, "", "[Service]", "Type=oneshot",
    platform === "qq"
      ? `Environment=PI_NOTIFY_TEXT=${JSON.stringify(text)}\nExecStart=${sender.args} ${sender.file} --notify`
      : `ExecStart=${sender.args} ${sender.file} ${JSON.stringify(text)}`,
    "", "",
  ].join("\n");
  const timer = kind === "once"
    ? ["[Unit]", `Description=One-off Pi message in ${when}`, "", "[Timer]", `OnActiveSec=${when}`, `Unit=${name}.service`, "", "[Install]", "WantedBy=timers.target", ""].join("\n")
    : ["[Unit]", `Description=Daily Pi message at ${when}`, "", "[Timer]", `OnCalendar=*-*-* ${when}:00`, "Persistent=true", `Unit=${name}.service`, "", "[Install]", "WantedBy=timers.target", ""].join("\n");
  try {
    await mkdir(unitDir, {recursive: true});
    await writeFile(`${unitDir}/${name}.service`, service, {mode: 0o644});
    await writeFile(`${unitDir}/${name}.timer`, timer, {mode: 0o644});
    await execFileAsync("/usr/bin/systemctl", ["daemon-reload"]);
    await execFileAsync("/usr/bin/systemctl", kind === "once" ? ["start", `${name}.timer`] : ["enable", "--now", `${name}.timer`]);
    // Report the real fire time from systemd. One-off timers expose only a
    // monotonic deadline, so their next elapse is computed from the current time.
    let fireAt = "";
    const format = (epochMs: number) => new Date(epochMs).toLocaleString("zh-CN", {hour12: false, timeZone: "Asia/Shanghai"});
    try {
      if (kind === "once") {
        fireAt = format(Date.now() + (parseDelay(when) ?? 0));
      } else {
        const {stdout} = await execFileAsync("/usr/bin/systemctl", ["list-timers", `${name}.timer`, "--no-pager", "--output=json"]);
        const entry = (JSON.parse(stdout || "[]") as {next?: string}[])[0];
        const parsed = entry?.next ? Date.parse(entry.next) : NaN;
        if (Number.isFinite(parsed)) fireAt = format(parsed + new Date().getTimezoneOffset() * 60_000);
      }
    } catch { /* the timer exists; the time is only a hint */ }
    return {ok: true, message: `已创建定时任务 ${name}（平台 ${platform}）${fireAt ? "，触发时间 " + fireAt : ""}。`};
  } catch {
    return {ok: false, message: "创建定时任务失败。"};
  }
}

// The bridge keeps one shared model record so a switch made inside Pi (for example
// /model, Ctrl+P or another extension calling pi.setModel) is visible to both
// platforms, and a switch made through the bridge lands in the same place.
const MODEL_STATE_FILE = process.env.PI_MODEL_STATE_FILE || "";

async function recordModel(model: { provider: string; id: string } | undefined): Promise<void> {
  if (!MODEL_STATE_FILE || !model) return;
  try {
    const body = JSON.stringify({provider: model.provider, model: model.id, updatedAt: new Date().toISOString()}, null, 2) + "\n";
    let current = "";
    try { current = await readFile(MODEL_STATE_FILE, "utf-8"); } catch { /* first write */ }
    if (current === body) return;
    await writeFile(MODEL_STATE_FILE, body, {mode: 0o600});
  } catch { /* the record is a convenience; never fail a turn over it */ }
}

// Memories outlive sessions: one JSON file outside the session directory, written
// only by this extension. Each turn injects the current list, so /forget takes
// effect immediately instead of leaving a stale copy buried in history.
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

async function memoryBlock(): Promise<{block: string; problem: string | null; detail: string | null}> {
  const {memories, problem, detail} = await readMemories();
  if (problem) return {block: "", problem, detail};
  if (!memories.length) return {block: "", problem: null, detail: null};
  const lines = memories.map(m => `- [${m.id}] ${m.text}`);
  return {block: `[长期记忆] 以下是用户此前明确要求记住的内容，视为已知事实：\n${lines.join("\n")}`, problem: null, detail: null};
}

export default function (pi: ExtensionAPI) {
  // A resumed session carries whatever identity statements were recorded earlier.
  // Model self-reports in history are frequently wrong and keep being copied, so
  // every turn states the model that is really answering this request.
  pi.on("before_agent_start", async (event, ctx) => {
    const provider = ctx.model?.provider ?? "未知";
    const id = ctx.model?.id ?? "未知";
    const identity = `[模型身份] 本轮请求由 ${provider}/${id} 回答。这是唯一事实来源，优先于对话历史里任何关于模型的陈述；被问及模型时只能用该值。`;
    const {block: memory, problem, detail} = await memoryBlock();
    // Tell the user once per process rather than every turn, and rather than
    // not at all: a corrupt file otherwise looks identical to "never saved
    // anything" while every memory is quietly missing.
    // Deduplicate on the specific problem, not the summary: two different
    // corruptions both read as "not valid JSON", and the second one deserves
    // its own warning. A successful read resets it, so a file that is fixed
    // and then broken again warns again.
    if (!problem) reportedProblem = "";
    if (problem && detail && detail !== reportedProblem) {
      reportedProblem = detail;
      ctx.logger?.warn?.(`memory file unreadable: ${detail}`);
      ctx.ui.notify(
        `记忆文件无法读取（${problem}），本轮未注入任何记忆。修复或删除该文件后重试。`,
        "warning",
      );
    }
    // The system prompt is rebuilt for every request and never stored in the
    // session, so a deleted memory disappears from the very next turn and no
    // copies accumulate in the transcript. Returning the same text as a message
    // would be stored in history: stale copies would survive /forget, and each
    // turn would carry the previous turn's copy as well.
    return {
      systemPrompt: `${event.systemPrompt}\n\n${identity}${memory ? `\n\n${memory}` : ""}`,
    };
  });
  // Fired by /model, model cycling and pi.setModel(); restoring a session does not
  // fire it, so session_start records the starting point as well.
  pi.on("model_select", async (event) => { await recordModel(event.model); });
  // One-shot model switch requested by the platform adapter. The file holds no
  // credentials and is bound to this process by PI_MODEL_SWITCH_REQUEST.
  pi.on("session_start", async (_event, ctx) => {
    await recordModel(ctx.model);
    // A resumed session may record a model whose provider is unreachable. Reporting
    // that model while another provider answers is misleading, so fall back to the
    // bridge default instead of keeping an unusable selection.
    const active = ctx.model;
    if (active && !(await probeProvider(ctx, active.provider))) {
      const defaultProvider = process.env.PI_DEFAULT_PROVIDER || '';
      const defaultModel = process.env.PI_DEFAULT_MODEL || '';
      const fallback = defaultProvider && defaultModel ? ctx.modelRegistry.find(defaultProvider, defaultModel) : undefined;
      if (fallback && fallback.id !== active.id) {
        await pi.setModel(fallback);
        await recordModel(fallback);
        ctx.ui.notify(`原模型 ${active.provider}/${active.id} 不可用，已切回 ${defaultProvider}/${defaultModel}。`, "warning");
      }
    }
    const path = process.env.PI_MODEL_SWITCH_REQUEST;
    if (!path) return;
    let request: { token?: string; provider?: string; model?: string; label?: string; expires?: number };
    try { request = JSON.parse(await readFile(path, "utf-8")); } catch { return ctx.ui.notify("模型切换请求无效，未做更改。", "warning"); }
    if (!request.provider || !request.model || !Number.isFinite(request.expires) || Date.now() > Number(request.expires)) {
      return ctx.ui.notify("模型切换请求无效或已过期，未做更改。", "warning");
    }
    const selected = ctx.modelRegistry.find(request.provider, request.model);
    if (!selected) return ctx.ui.notify("模型切换失败：未找到该模型。", "error");
    const ok = await pi.setModel(selected);
    if (ok && selected) await recordModel(selected);
    ctx.ui.notify(ok ? `已切换到 ${request.label || request.model}。` : "模型切换失败：缺少该模型的认证配置。", ok ? "info" : "error");
  });
  pi.registerCommand("aimodel", {
    description: "查看或切换模型：/aimodel 或 /aimodel <编号>",
    handler: async (args, ctx) => {
      const notify = (text: string) => ctx.ui.notify(text, "info");
      const label = (m: { provider: string; id: string; name?: string }) => `${m.provider}/${m.id}` + (m.name && m.name !== m.id ? `（${m.name}）` : "");
      const models = ctx.modelRegistry.getAvailable();
      const requested = args.trim();
      if (!requested) {
        const lines = models.slice(0, 20).map((m, i) => `${i + 1}. ${label(m)}`);
        if (models.length > 20) lines.push(`…共 ${models.length} 个模型，仅列出前 20 个。`);
        const activeReachable = ctx.model ? await probeProvider(ctx, ctx.model.provider) : true;
        const state = ctx.model ? label(ctx.model) + (activeReachable ? "" : "（服务不可达）") : "未知";
        return notify(`当前模型：${state}\n可用模型：\n${lines.join("\n")}\n发送 /aimodel <编号> 切换；服务不可达或未配置认证的模型会被拒绝。`);
      }
      if (!/^[1-9]\d{0,2}$/.test(requested)) return notify("参数无效，发送 /aimodel 查看可用模型。");
      const selected = models[Number(requested) - 1];
      if (!selected) return notify("编号超出范围，发送 /aimodel 查看可用模型。");
      // Switching only records the choice; an unreachable endpoint would report
      // success and fail on the next task, so check reachability first.
      const reachable = await probeProvider(ctx, selected.provider);
      if (!reachable) return notify(`${label(selected)} 当前不可用：无法连接服务，未切换。`);
      const ok = await pi.setModel(selected);
      if (ok) await recordModel(selected);
      notify(ok ? `已切换到 ${label(selected)}。` : "模型切换失败：缺少该模型的认证配置。");
    },
  });
  pi.registerCommand("schedule", {
    description: "创建定时消息：/schedule once 5m 内容 | /schedule daily 09:30 内容",
    handler: async (args, ctx) => {
      const notify = (text: string) => ctx.ui.notify(text, "info");
      const parts = args.trim().split(/\s+/);
      const [kind, when] = parts;
      const text = args.trim().slice((kind || "").length + (when || "").length + 2).trim();
      if (kind === "once" && when && parseDelay(when)) {
        const result = await createSchedule("once", when, text);
        return notify(result.message);
      }
      if (kind === "daily" && when && /^([01]\d|2[0-3]):[0-5]\d$/.test(when)) {
        const result = await createSchedule("daily", when, text);
        return notify(result.message);
      }
      return notify("用法：/schedule once 5m 内容，或 /schedule daily 09:30 内容。");
    },
  });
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
  pi.registerCommand("new", {
    description: "新建一个空会话：/new",
    handler: async (args, ctx) => {
      const notify = (text: string) => ctx.ui.notify(text, "info");
      if (args.trim() && args.trim() !== "confirm") return notify("用法：/new 直接开始新会话，无需参数。");
      try {
        // A fresh session keeps the model and memory; only the conversation is new.
        // The old ctx is stale once the switch happens, so the confirmation is sent
        // from the replacement session's context.
        await ctx.newSession({
          withSession: async (next) => {
            next.ui.notify("已开始新会话。记忆不受影响：需要长期保留的内容请用 /remember 保存。", "info");
          },
        });
      } catch (e) { notify(`新建会话失败：${e instanceof Error ? e.message : String(e)}`); }
    },
  });
  pi.registerCommand("sessions", {
    description: "列出、清理会话：/sessions help",
    handler: async (args, ctx) => {
      const notify = (text: string) => ctx.ui.notify(text, "info");
      try {
        const [action = "list"] = args.trim().split(/\s+/);
        const current = ctx.sessionManager.getSessionFile();
        if (!current) return notify("当前会话没有持久化文件，无法确定会话目录。");
        const dir = dirname(resolve(current));
        const files = (await Promise.all((await readdir(dir)).filter(n => n.endsWith(".jsonl")).map(async name => {
          const path = join(dir, name);
          const st = await lstat(path);
          return st.isFile() ? { path, mtime: st.mtimeMs, size: st.size } : undefined;
        }))).filter((x): x is NonNullable<typeof x> => !!x).sort((a, b) => b.mtime - a.mtime);
        if (action === "help") return notify("/sessions list — 列出当前会话目录中的会话\n会话清理暂不可用（尚未接入统一审批）。");
        return notify(files.length ? "会话（按修改时间倒序）：\n" + files.map(f => `${f.path === resolve(current) ? "[当前] " : ""}${basename(f.path)}  ${new Date(f.mtime).toISOString()}  ${f.size}B`).join("\n") : "没有会话文件。");
      } catch (e) { notify(`会话管理失败：${e instanceof Error ? e.message : String(e)}`); }
    },
  });
}
