import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readdir, lstat, readFile } from "node:fs/promises";
import { dirname, join, resolve, basename } from "node:path";
import { connect } from "node:net";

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

export default function (pi: ExtensionAPI) {
  // One-shot model switch requested by the platform adapter. The file holds no
  // credentials and is bound to this process by PI_MODEL_SWITCH_REQUEST.
  pi.on("session_start", async (_event, ctx) => {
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
      notify(ok ? `已切换到 ${label(selected)}。` : "模型切换失败：缺少该模型的认证配置。");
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
