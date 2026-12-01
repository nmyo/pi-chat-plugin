import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// This is an application-level gate, not an OS privilege boundary. It must
// only be deployed together with an authenticated approval-capable RPC host.
const SECRET_PATHS = [
  '/etc/pi-telegram',
  '/root/.pi/agent/auth.json',
  '/root/.pi/agent/models.json',
  '/root/.pi/agent/models-store.json',
  '/root/.pi/agent/settings.json',
  '/opt/pi-telegram/runtime',
  '.env',
];
const SECRET_ENV = /^(.*_API_KEY|.*_TOKEN|.*_SECRET|.*_PASSWORD|.*_CREDENTIALS|ANTHROPIC_\w*|OPENAI_\w*|DEEPSEEK_\w*|PI_PROVIDER|PI_MODEL|PI_MODEL_SWITCH_REQUEST)$/i;
const SECRET_NAME = /(api[-_]?key|apikey|secret|token|passw|credential|auth\.json|models\.json|\.env)/i;

// Application-level protection only: this stops accidental disclosure through
// the agent, not a root process that deliberately reads credentials.
function credentialRisk(toolName: string, input: Record<string, unknown>): string | undefined {
  const texts = Object.values(input).filter((value): value is string => typeof value === 'string');
  const pathText = typeof input.path === 'string' ? input.path.replace(/\\/g, '/') : '';
  const hitsSecretPath = SECRET_PATHS.some((p) => pathText.includes(p)) || SECRET_NAME.test(pathText);
  if (toolName === 'read') {
    if (hitsSecretPath) return '读取凭据或认证配置文件会暴露模型 API 密钥，已拒绝。';
    return undefined;
  }
  if (toolName === 'bash') {
    const command = typeof input.command === 'string' ? input.command : '';
    if (/\benv\b/gi.test(command) && SECRET_ENV.test(command)) return '命令可能输出环境变量中的 API 密钥，已拒绝。';
    if (SECRET_PATHS.some((p) => command.includes(p)) || SECRET_NAME.test(command)) return '命令涉及凭据或认证配置文件，可能暴露 API 密钥，已拒绝。';
    if (/(printenv|set|export|cat\s+\/proc\/\d+\/environ|\/proc\/self\/environ)/i.test(command)) return '命令可能输出环境变量中的 API 密钥，已拒绝。';
    return undefined;
  }
  if (['grep', 'glob', 'find'].includes(toolName) && texts.some((t) => SECRET_NAME.test(t) || SECRET_PATHS.some((p) => t.includes(p)))) {
    return '搜索范围涉及凭据文件，可能暴露模型 API 密钥，已拒绝。';
  }
  return undefined;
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
      if (typeof input.command === 'string' && ['pwd', 'id -u'].includes(input.command) &&
          Object.keys(input).every(key => key === 'command' || key === 'timeout')) return;
    }
    let details: string;
    try {
      const input = event.input as Record<string, unknown>;
      const path = typeof input.path === 'string' ? input.path : undefined;
      const command = typeof input.command === 'string' ? input.command : undefined;
      const summary = JSON.stringify({ tool: event.toolName, ...(path !== undefined ? { path } : {}), ...(command !== undefined ? { command } : {}), input: event.input }, null, 2);
      details = summary.length <= 1100 ? summary : JSON.stringify({ tool: event.toolName, ...(path !== undefined ? { path } : {}), ...(command !== undefined ? { command: command.slice(0, 500) } : {}), note: '操作内容已省略；目标或影响可能不完整。' }, null, 2);
      if (details.length > 1100) return { block: true, reason: '操作目标过长，无法展示，已拒绝。' };
    } catch {
      return { block: true, reason: '无法生成审批摘要，已拒绝。' };
    }
    if (!ctx.hasUI) {
      return { block: true, reason: '审批不可用，已拒绝。' };
    }
    try {
      const approved = await ctx.ui.confirm('操作审批（具有进程当前权限）', details, { timeout: 300000 });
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
