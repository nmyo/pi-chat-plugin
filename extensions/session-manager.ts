import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readdir, lstat, mkdir, rename } from "node:fs/promises";
import { dirname, join, resolve, basename } from "node:path";
import { randomBytes } from "node:crypto";

export default function (pi: ExtensionAPI) {
  let pending: { token: string; files: { path: string; mtime: number; size: number; ino: number }[]; expires: number } | undefined;
  pi.registerCommand("sessions", {
    description: "列出、清理会话：/sessions help",
    handler: async (args, ctx) => {
      const notify = (text: string) => ctx.ui.notify(text, "info");
      try {
        const [action = "list", arg, extra] = args.trim().split(/\s+/);
        const current = ctx.sessionManager.getSessionFile();
        if (!current) return notify("当前会话没有持久化文件，无法确定会话目录。");
        const dir = dirname(resolve(current));
        const files = (await Promise.all((await readdir(dir)).filter(n => n.endsWith(".jsonl")).map(async name => {
          const path = join(dir, name);
          const st = await lstat(path);
          return st.isFile() ? { path, mtime: st.mtimeMs, size: st.size, ino: st.ino } : undefined;
        }))).filter((x): x is NonNullable<typeof x> => !!x).sort((a, b) => b.mtime - a.mtime);
        if (action === "help") return notify("/sessions list — 列出会话\n/sessions delete <文件名或唯一ID前缀> — 预览单个会话\n/sessions clean <天数> — 预览超过指定天数的会话（至少1天）\n/sessions confirm <确认码> — 移入回收目录\n/sessions cancel — 取消\n当前会话受保护；其他正在使用的会话无法自动识别，请勿清理。回收目录：" + join(dir, ".trash"));
        if (action === "list") return notify(files.length ? "会话（按修改时间倒序）：\n" + files.map(f => `${f.path === resolve(current) ? "[当前] " : ""}${basename(f.path)}  ${new Date(f.mtime).toISOString()}  ${f.size}B`).join("\n") : "没有会话文件。");
        if (action === "cancel") { pending = undefined; return notify("已取消。"); }
        if (action === "confirm") {
          // Session commands execute outside tool_call. Fail closed until they
          // are integrated with the common approval gate.
          pending = undefined;
          return notify("会话清理暂不可用：尚未接入统一审批。");
        }
        let selected: typeof files = [];
        if (action === "delete" && arg && !extra) {
          selected = files.filter(f => basename(f.path) === arg || basename(f.path).split("_").slice(1).join("_").startsWith(arg));
          if (selected.length !== 1) return notify("未找到唯一匹配的会话，请使用完整文件名或更长的 ID 前缀。");
        } else if (action === "clean" && arg && !extra && /^[1-9]\d*$/.test(arg) && Number.isSafeInteger(Number(arg))) {
          selected = files.filter(f => f.mtime < Date.now() - Number(arg) * 86400000);
        } else return notify("参数无效，使用 /sessions help 查看帮助。");
        selected = selected.filter(f => f.path !== resolve(current));
        if (!selected.length) return notify("没有可清理的会话（当前会话受保护）。");
        const token = randomBytes(4).toString("hex"); pending = { token, files: selected, expires: Date.now() + 5 * 60_000 };
        notify(`将移入回收目录 ${selected.length} 个会话（请确认没有其他进程正在使用）：\n${selected.map(f => basename(f.path)).join("\n")}\n5分钟内发送 /sessions confirm ${token} 确认；/sessions cancel 取消。`);
      } catch (e) { notify(`会话管理失败：${e instanceof Error ? e.message : String(e)}`); }
    },
  });
}
