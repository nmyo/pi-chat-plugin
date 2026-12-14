import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFile, access, writeFile, mkdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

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
  return process.env.PI_PLATFORM || "telegram";
}

// systemd expands unit specifiers (%n, %d, %t ...) in ExecStart's arguments, so a
// reminder that contains a percent sign would be rewritten: measured on this host,
// `100%done` reaches the sender as `/run/credentials/<unit>.servicedone`. Doubling
// every % is the documented escape. Environment= values are not expanded (measured
// the same way), which is why the QQ path below needs no escaping -- the two
// platforms compose their unit differently.
const escapeSpecifiers = (text: string) => text.replace(/%/g, "%%");

function parseDelay(value: string): number | undefined {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
  if (!match || (!match[1] && !match[2] && !match[3])) return undefined;
  const [h, m, s] = [Number(match[1] || 0), Number(match[2] || 0), Number(match[3] || 0)];
  const total = ((h * 60 + m) * 60 + s) * 1000;
  return total > 0 && total <= 30 * 24 * 3600_000 ? total : undefined;
}

// Where a scheduled reminder is sent back to. `PI_CHAT_USER` names the session
// directory and is a digest whenever the platform id is not a plain token, so it is
// not an address: a reminder sent to a digest arrives nowhere. The bridges therefore
// pass the id itself in `PI_CHAT_ID`, and that is the only value used here.
export function reminderChat(env: Record<string, string | undefined>, platform: string): string {
  const id = String(env.PI_CHAT_ID ?? "");
  // A newline or a quote would end the unit line it is written into, so anything
  // that is not a plain id is refused rather than escaped into something else.
  if (!id || id.length > 256 || /\s/.test(id)) return "";
  // notify.py takes the id as an argument and only understands numeric ids; the QQ
  // sender reads it from the environment and takes the openid as it is.
  return platform === "telegram" && !/^\d+$/.test(id) ? "" : id;
}

async function createSchedule(kind: "once" | "daily", when: string, text: string): Promise<{ok: boolean; message: string}> {
  const platform = schedulePlatform();
  const sender = PLATFORM_SENDER[platform];
  if (!sender) return {ok: false, message: "当前平台不支持定时任务。"};
  try { await access(sender.file); } catch { return {ok: false, message: "当前平台缺少发送入口，无法创建定时任务。"}; }
  if (!text.trim()) return {ok: false, message: "定时内容不能为空。"};
  const name = `pi-${kind}-${Date.now()}`;
  // The reminder goes back to the chat that created it: a guest's timer that rang in
  // the owner's chat would show up where it was never asked for. Without a chat the
  // sender falls back to the configured owner, which is the single-user case.
  const chatUser = reminderChat(process.env, platform);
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
      ? `Environment=PI_NOTIFY_TEXT=${JSON.stringify(text)}${chatUser ? `\nEnvironment=PI_NOTIFY_CHAT=${JSON.stringify(chatUser)}` : ""}\nExecStart=${sender.args} ${sender.file} --notify`
      // notify.py takes the chat as an argument; the QQ sender reads Pi's chat from
      // the environment above. reminderChat has already dropped an id notify.py
      // could not use.
      : `ExecStart=${sender.args} ${sender.file}${chatUser ? ` --chat ${chatUser}` : ""} ${JSON.stringify(escapeSpecifiers(text))}`,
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
    // Saying the model internally is what stops stale self-reports; volunteering it
    // is not. The line is for grounding, so answers mention it only when asked.
    let identity = `[模型身份] 本轮请求由 ${provider}/${id} 回答。这是唯一事实来源，优先于对话历史里任何关于模型的陈述；用户明确询问模型或供应商时才能用该值回答，其他回答里不要主动提及或暴露模型。`;
    // The bridge cannot know this: `input` lives in models.json, which holds the
    // API key and is on the protected list, but Pi has already resolved it into
    // `ctx.model`. Saying it here settles the one thing that otherwise goes
    // wrong silently -- an image forwarded to a text-only model is dropped, and
    // the model then answers by guessing at a picture it never received.
    const sees = Array.isArray(ctx.model?.input) && ctx.model.input.includes("image");
    identity += sees
      ? `\n[能力] 该模型支持图片输入：收到的图片已随消息提供，可以直接查看，不要说看不到。`
      : `\n[能力] 该模型只接受文字输入：图片不会送达，看不到就说看不到，绝不猜测图片内容。`;
    return { systemPrompt: `${event.systemPrompt}\n\n${identity}` };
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
  // /model is not registered here: Pi's own /model is an interactive-mode
  // selector, so the switch is a bridge command that asks this child for
  // `get_available_models` / `set_model` over RPC. The `model_select` hook above is
  // what records the choice, whichever side asked for it.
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
}
