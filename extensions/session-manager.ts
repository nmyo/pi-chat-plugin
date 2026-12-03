import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readdir, lstat, readFile, access, writeFile, mkdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { dirname, join, resolve, basename } from "node:path";
import { memoryBlock, noteProblem, registerMemoryCommands } from "./memory.ts";
import { connect } from "node:net";

const execFileAsync = promisify(execFile);

// A switch only records the choice locally, so an unreachable endpoint would report
// success and fail on the next task. `PI_MODEL_ENDPOINTS` is the only place that
// decides what gets probed: the launcher merges every configured endpoint and passes
// the result down, so this module never re-derives endpoints or falls back to the
// registry (that fallback was discarded by the next check, and a thrown auth error
// was read as "reachable").
export type Reach = "trusted" | "reachable" | "unreachable";

function configuredEndpoints(): Record<string, string> {
  try { return JSON.parse(process.env.PI_MODEL_ENDPOINTS || '{}') as Record<string, string>; } catch { return {}; }
}

// Open a TCP connection to the endpoint. Credentials in the URL are stripped before
// anything is built, so a probe failure can never echo them into chat.
export async function probeEndpoint(baseUrl: string): Promise<Reach> {
  let url: URL;
  try { url = new URL(baseUrl); } catch { return "unreachable"; }
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  try {
    await new Promise<void>((resolve, reject) => {
      const socket = connect({ host: url.hostname, port });
      const done = (error?: Error) => { socket.destroy(); error ? reject(error) : resolve(); };
      socket.setTimeout(5000, () => done(new Error("timeout")));
      socket.once("connect", () => done());
      socket.once("error", done);
    });
    return "reachable";
  } catch { return "unreachable"; }
}

// No endpoint recorded for this provider means nothing to check: built-in providers
// are trusted rather than reported broken.
export async function probeProvider(providerId: string): Promise<Reach> {
  const baseUrl = configuredEndpoints()[providerId];
  return baseUrl ? probeEndpoint(baseUrl) : "trusted";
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
  // A one-off timer stays loaded after it fires: systemd keeps it `active
  // (elapsed)` and its two files in /etc/systemd/system forever, so every reminder
  // left a permanent unit pair behind. The cleanup runs as part of the unit that
  // just fired and has to do both halves. Deleting the files alone is not enough --
  // systemd keeps the loaded unit until it is told to stop, which is what leaves a
  // `not-found ... active` ghost behind. And the stop needs `--no-block`: it is
  // called from inside the unit being stopped, so waiting for it would hang.
  // The leading `-` makes systemd ignore the cleanup's exit status, so a failed
  // cleanup never marks a delivered reminder as failed.
  const selfClean = kind === "once"
    ? `\nExecStartPost=-/bin/sh -c 'systemctl disable --now --no-block ${name}.timer; rm -f ${unitDir}/${name}.service ${unitDir}/${name}.timer; systemctl daemon-reload'`
    : "";
  const service = [
    "[Unit]", `Description=Pi scheduled ${kind} message`, "", "[Service]", "Type=oneshot",
    platform === "qq"
      ? `Environment=PI_NOTIFY_TEXT=${JSON.stringify(text)}\nExecStart=${sender.args} ${sender.file} --notify`
      : `ExecStart=${sender.args} ${sender.file} ${JSON.stringify(text)}`,
    selfClean, "", "",
  ].filter((line, i, all) => !(line === "" && all[i - 1] === "" && all[i - 2] === "")).join("\n");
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
  } catch (e) {
    // Same reasoning: the reply stays plain, the journal keeps the cause.
    process.stderr.write(`[schedule] 创建失败：${e instanceof Error ? e.message : String(e)}\n`);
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
  } catch (e) {
    // The record is a convenience and must never fail a turn, but silence hid a
    // missing import for a long time: the switch reported success and was lost.
    process.stderr.write(`[model-state] 写入 ${MODEL_STATE_FILE} 失败：${e instanceof Error ? e.message : String(e)}\n`);
  }
}

export default function (pi: ExtensionAPI) {
  // A resumed session carries whatever identity statements were recorded earlier.
  // Model self-reports in history are frequently wrong and keep being copied, so
  // every turn states the model that is really answering this request.
  pi.on("before_agent_start", async (event, ctx) => {
    const provider = ctx.model?.provider ?? "未知";
    const id = ctx.model?.id ?? "未知";
    let identity = `[模型身份] 本轮请求由 ${provider}/${id} 回答。这是唯一事实来源，优先于对话历史里任何关于模型的陈述；被问及模型时只能用该值。`;
    // The bridge cannot know this: `input` lives in models.json, which holds the
    // API key and is on the protected list, but Pi has already resolved it into
    // `ctx.model`. Saying it here settles the one thing that otherwise goes
    // wrong silently -- an image forwarded to a text-only model is dropped, and
    // the model then answers by guessing at a picture it never received.
    const sees = Array.isArray(ctx.model?.input) && ctx.model.input.includes("image");
    identity += sees
      ? `\n[能力] 该模型支持图片输入：收到的图片已随消息提供，可以直接查看，不要说看不到。`
      : `\n[能力] 该模型只接受文字输入：图片不会送达，看不到就说看不到，绝不猜测图片内容。`;
    const {block: memory, problem, detail} = await memoryBlock();
    // Tell the user once per process rather than every turn, and rather than
    // not at all: a corrupt file otherwise looks identical to "never saved
    // anything" while every memory is quietly missing.
    // Deduplicate on the specific problem, not the summary: two different
    // corruptions both read as "not valid JSON", and the second one deserves
    // its own warning. A successful read resets it, so a file that is fixed
    // and then broken again warns again.
    if (noteProblem(problem, detail)) {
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
  // Fired once per session; records the starting model and rescues a selection whose
  // provider has since become unreachable.
  pi.on("session_start", async (_event, ctx) => {
    await recordModel(ctx.model);
    // A resumed session may record a model whose provider is unreachable. Reporting
    // that model while another provider answers is misleading, so fall back to the
    // bridge default instead of keeping an unusable selection.
    const active = ctx.model;
    if (active && (await probeProvider(active.provider)) === "unreachable") {
      const defaultProvider = process.env.PI_DEFAULT_PROVIDER || '';
      const defaultModel = process.env.PI_DEFAULT_MODEL || '';
      const fallback = defaultProvider && defaultModel ? ctx.modelRegistry.find(defaultProvider, defaultModel) : undefined;
      if (fallback && fallback.id !== active.id) {
        await pi.setModel(fallback);
        await recordModel(fallback);
        ctx.ui.notify(`原模型 ${active.provider}/${active.id} 不可用，已切回 ${defaultProvider}/${defaultModel}。`, "warning");
      }
    }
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
        const activeReach = ctx.model ? await probeProvider(ctx.model.provider) : "trusted";
        const state = ctx.model ? label(ctx.model) + (activeReach === "unreachable" ? "（服务不可达）" : "") : "未知";
        return notify(`当前模型：${state}\n可用模型：\n${lines.join("\n")}\n发送 /aimodel <编号> 切换；服务不可达或未配置认证的模型会被拒绝。`);
      }
      if (!/^[1-9]\d{0,2}$/.test(requested)) return notify("参数无效，发送 /aimodel 查看可用模型。");
      const selected = models[Number(requested) - 1];
      if (!selected) return notify("编号超出范围，发送 /aimodel 查看可用模型。");
      // Switching only records the choice; an unreachable endpoint would report
      // success and fail on the next task, so check reachability first.
      if ((await probeProvider(selected.provider)) === "unreachable") return notify(`${label(selected)} 当前不可用：无法连接服务，未切换。`);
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
  registerMemoryCommands(pi);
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
