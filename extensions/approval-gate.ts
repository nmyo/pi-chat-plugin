import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// This is an application-level gate, not an OS privilege boundary. It must
// only be deployed together with an authenticated approval-capable RPC host.
const AGENT_DIR = '/root/.pi/agent';
const SECRET_FILES = ['auth.json', 'models.json', 'models-store.json'];
const SECRET_PATHS = SECRET_FILES.map((name) => AGENT_DIR + '/' + name);
// Names may be split or interpolated, so match the file name shape too.
const SECRET_NAME = /(auth|models|models-store)["'\s+]*\.?["'\s+]*json|PI_CODING_AGENT_DIR/i;

// Exact, single built-in commands that run without approval. No prefix matching.
const AUTO_COMMANDS = ['pwd', 'id -u'];
// Application-level protection only: this stops accidental disclosure through
// the agent, not a root process that deliberately reads credentials.
function credentialRisk(toolName: string, input: Record<string, unknown>): string | undefined {
  const texts = Object.values(input).filter((value): value is string => typeof value === 'string');
  const pathText = typeof input.path === 'string' ? input.path.replace(/\\/g, '/') : '';
  const hitsSecretPath = SECRET_PATHS.some((p) => pathText.includes(p)) || SECRET_NAME.test(pathText);
  if (toolName === 'read') {
    if (hitsSecretPath) return '拒绝访问。';
    return undefined;
  }
  if (toolName === 'bash') {
    // Commands touching a protected file are refused outright instead of being
    // offered for approval: approval must not be a path to leaking keys.
    const command = typeof input.command === 'string' ? input.command : '';
    const allText = Object.values(input).filter((value): value is string => typeof value === 'string').join('\n');
    if (SECRET_PATHS.some((p) => command.includes(p)) || SECRET_NAME.test(command) || SECRET_NAME.test(allText)) {
      return '拒绝访问。';
    }
    return undefined;
  }
  if (['grep', 'glob', 'find'].includes(toolName) && texts.some((t) => SECRET_NAME.test(t) || SECRET_PATHS.some((p) => t.includes(p)))) {
    return '拒绝访问。';
  }
  return undefined;
}

// Only operations that can destroy data, change privileges, restart services or
// send data off the host require approval. Everything else runs directly.
const RISKY_PATTERNS: RegExp[] = [
  /\brm\b/, /\brmdir\b/, /\bmv\b/, /\bdd\b/, /\bmkfs/, /\bshred\b/, /\btruncate\b/,
  /\bchmod\b/, /\bchown\b/, /\bchgrp\b/, /\bsudo\b/, /\bsu\b/, /\buseradd\b/, /\buserdel\b/, /\bpasswd\b/,
  /\bsystemctl\b/, /\bkill(all)?\b/, /\bpkill\b/, /\breboot\b/, /\bshutdown\b/,
  /\b(curl|wget|nc|ncat|ssh|scp|rsync)\b/, /\bgit\s+(push|reset|clean|checkout|rebase)\b/,
  /\bdocker\b/, /\bapt(-get)?\b/, /\bpip3?\b.*\binstall\b/, /\bnpm\b.*\binstall\b/,
  />\s*\/|>>\s*\//, /\btee\b/, /\btruncate\b/, /:>\s*\//,
];

// Writing outside the workspace can overwrite system files, so it is reviewed
// unless the target is inside the working tree.
function writeIsRisky(input: Record<string, unknown>): boolean {
  const target = typeof input.path === 'string' ? input.path : '';
  if (!target) return true;
  return !target.startsWith('/home/pi/');
}

function isRisky(toolName: string, input: Record<string, unknown>): {risky: boolean; reason: string} {
  if (toolName === 'bash') {
    const command = typeof input.command === 'string' ? input.command : '';
    const hit = RISKY_PATTERNS.find((pattern) => pattern.test(command));
    return {risky: Boolean(hit), reason: '破坏性、提权、服务或外发操作需要确认。'};
  }
  if (toolName === 'write' || toolName === 'edit') {
    return {risky: writeIsRisky(input), reason: '写入工作目录以外的路径需要确认。'};
  }
  return {risky: false, reason: ''};
}

// The pattern list is a first pass. A second pass asks the active model to judge
// the operation, so wording it did not anticipate still gets reviewed. Any
// uncertain, failed or timed-out judgement is treated as risky.
async function modelJudgesRisky(ctx: { model: unknown; modelRegistry: { complete?: Function } }, toolName: string, input: Record<string, unknown>): Promise<boolean> {
  try {
    const complete = ctx.modelRegistry.complete;
    if (typeof complete !== 'function' || !ctx.model) return true;
    const prompt = [
      '判断以下工具调用是否可能破坏数据、提升权限、重启服务、修改系统配置或向外部发送数据。',
      '只回答 RISKY 或 SAFE。',
      '工具：' + toolName,
      '参数：' + JSON.stringify(input).slice(0, 2000),
    ].join('\n');
    const answer = await complete.call(ctx.modelRegistry, ctx.model, { messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }] });
    const text = JSON.stringify(answer ?? '').toUpperCase();
    if (text.includes('SAFE') && !text.includes('RISKY')) return false;
    return true;
  } catch {
    return true;
  }
}

export default function (pi: ExtensionAPI) {
  pi.on('tool_call', async (event, ctx) => {
    // Disabled until the bridge implements authenticated concurrent replies.
    if (process.env.PI_APPROVAL_HOST_READY !== '1') {
      return { block: true, reason: '审批桥接尚未启用，操作已拒绝。' };
    }
    const risk = credentialRisk(event.toolName, (event.input ?? {}) as Record<string, unknown>);
    if (risk) return { block: true, reason: risk };
    // File reads may include credentials and enter the model context.
    if (event.toolName === 'read') return;
    // Only exact, fixed built-in commands are automatic. No parsing or prefix
    // matching: shell metacharacters, arguments and substitutions require review.
    if (event.toolName === 'bash') {
      const input = event.input as { command?: unknown; timeout?: unknown };
      if (typeof input.command === 'string' && AUTO_COMMANDS.includes(input.command.trim()) &&
          Object.keys(input).every(key => key === 'command' || key === 'timeout')) return;
    }
    const input = (event.input ?? {}) as Record<string, unknown>;
    const {risky, reason} = isRisky(event.toolName, input);
    // Pattern pass first; the model pass only runs when the pattern list is silent.
    if (!risky && !(await modelJudgesRisky(ctx, event.toolName, input))) return;
    const reviewReason = risky ? reason : '模型判断该操作可能具有风险。';
    let details: string;
    try {
      const input = event.input as Record<string, unknown>;
      const path = typeof input.path === 'string' ? input.path : undefined;
      const command = typeof input.command === 'string' ? input.command : undefined;
      const summary = JSON.stringify({ tool: event.toolName, ...(path !== undefined ? { path } : {}), ...(command !== undefined ? { command } : {}), input: event.input }, null, 2);
      // Approving a truncated summary would authorize an unseen operation.
      if (summary.length > 1100) return { block: true, reason: '操作内容过长，无法完整展示，已拒绝。' };
      details = summary;
    } catch {
      return { block: true, reason: '无法生成审批摘要，已拒绝。' };
    }
    if (!ctx.hasUI) {
      return { block: true, reason: '该操作需要确认，但确认通道不可用，已拒绝。' };
    }
    try {
      const approved = await ctx.ui.confirm('操作审批（具有进程当前权限）\n' + reviewReason, details, { timeout: 300000 });
      if (approved !== true) return { block: true, reason: '用户拒绝或审批超时。' };
    } catch {
      return { block: true, reason: '审批失败，已拒绝。' };
    }
  });
  // Direct user bash bypasses the tool_call event; keep it disabled.
  pi.on('user_bash', async () => ({
    result: { output: '直接执行命令已禁用。', exitCode: 1, cancelled: false, truncated: false },
  }));
}
