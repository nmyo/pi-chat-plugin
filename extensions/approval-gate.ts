import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { existsSync, lstatSync, realpathSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve, dirname, basename } from 'node:path';

// This is an application-level gate, not an OS privilege boundary. It must
// only be deployed together with an authenticated approval-capable RPC host.
// The launcher sets PI_AGENT_DIR from the same config the bridges use; the
// fallback keeps the extension usable when loaded standalone.
const AGENT_DIR = (process.env.PI_AGENT_DIR || '/root/.pi/agent').replace(/\\/g, '/');
const SECRET_FILES = ['auth.json', 'models.json', 'models-store.json'];
const SECRET_PATHS = [...SECRET_FILES.map((name) => AGENT_DIR + '/' + name), AGENT_DIR + '/chat-bridge/credentials'];
// Names may be split or interpolated, so match the file name shape too.
const SECRET_NAME = /(auth|models|models-store)["'\s+]*\.?["'\s+]*json|PI_CODING_AGENT_DIR/i;

// The approval title, lifetime and size caps live in one data file so the two
// bridges and this gate cannot drift apart: a bridge matches the title by
// prefix, so a change here that they do not see would silently turn every
// approval into an automatic refusal.
export const APPROVAL_FALLBACK = {
  title: '需要你确认的操作（以 root 权限执行）',
  ttl_seconds: 295,
  label: '需要确认（5 分钟内有效）',
};

function loadApprovalProtocol(): typeof APPROVAL_FALLBACK {
  const candidates: string[] = [];
  if (process.env.PI_BRIDGE_ROOT) candidates.push(join(process.env.PI_BRIDGE_ROOT, 'shared', 'approval-protocol.json'));
  try {
    candidates.push(fileURLToPath(new URL('../shared/approval-protocol.json', import.meta.url)));
  } catch { /* not resolvable when bundled; the fallback still works */ }
  for (const path of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<typeof APPROVAL_FALLBACK>;
      if (typeof parsed.title === 'string' && typeof parsed.ttl_seconds === 'number') {
        return {...APPROVAL_FALLBACK, ...parsed} as typeof APPROVAL_FALLBACK;
      }
    } catch { /* try the next location */ }
  }
  // Never fail closed on a missing data file: a gate that cannot show an
  // approval refuses every deletion, which looks like a broken bot.
  return APPROVAL_FALLBACK;
}

export const APPROVAL = loadApprovalProtocol();

// Exact, single built-in commands that run without approval. No prefix matching.
export const AUTO_COMMANDS = ['pwd', 'id -u'];
// Application-level protection only: this stops accidental disclosure through
// the agent, not a root process that deliberately reads credentials.
// A command mentions protected material when it names one of the files or the
// agent directory variable at all.
function mentionsSecret(command: string): boolean {
  return SECRET_PATHS.some((p) => command.includes(p)) ||
    SECRET_FILES.some((name) => command.includes(name)) ||
    command.includes('chat-bridge/credentials') ||
    /PI_CODING_AGENT_DIR/.test(command) ||
    // A wildcard in the agent directory reaches the protected files without
    // naming any of them, so this gate has to see it too -- otherwise it returns
    // "safe" before the content check ever runs.
    (command.includes(AGENT_DIR) && command.includes('*'));
}

// Reading, copying, encoding or dumping the file contents is refused; listing a
// path, printing the variable or searching for a word does not expose a key.
//
// Only a handful of operations cannot print a file. Enumerating the readers
// instead was a deny-list, and it failed on the first tool nobody listed:
// `grep .`, `awk 1`, `sed -n p` and `dd if=` printed the key while `cat` was
// refused. Anything that names a protected file is therefore refused unless it
// is one of these.
const NON_PRINTING = new Set([
  'ls', 'stat', 'file', 'wc', 'du',
  'md5sum', 'sha256sum', 'sha1sum',
  'realpath', 'readlink', 'basename', 'dirname',
]);

function isNonPrinting(command: string): boolean {
  // A chain or a redirection hides a second command the allow-list never saw:
  // `ls /f && cat /f` is only as safe as the `cat`.
  if (/[;&|<>`\n]|\$\(/.test(command)) return false;
  const words = command.trim().split(/\s+/);
  if (words[0] === 'grep') {
    // `-l` prints matching names. `-o`, `-c` and a bare pattern print the
    // matching text, which is the whole file when the pattern is `.`.
    return words.slice(1).some((word) => /^-[a-zA-Z]*l[a-zA-Z]*$/.test(word));
  }
  return NON_PRINTING.has(words[0]);
}

function revealsContents(command: string): boolean {
  // A reader counts only when the protected file is one of its operands.
  const readsProtected = SECRET_PATHS.some((path) => command.includes(path)) ||
    SECRET_FILES.some((name) => new RegExp('(^|[\\s/\'"])(auth|models|models-store)\\.json').test(command)) ||
    // A wildcard in the agent directory reaches the protected files without
    // naming any of them.
    (command.includes(AGENT_DIR) && command.includes('*'));
  if (!readsProtected) {
    // No protected file is named, so only a bare environment dump is a risk.
    return /(^|[\s;&|(])(printenv|env)\b(?!\s*\|)/.test(command) || /\/proc\/\w+\/environ/.test(command);
  }
  return !isNonPrinting(command);
}

// A bare environment dump prints every variable, so it exposes whatever token
// happens to be in one. Filtering it (printenv | grep PI_) is fine, which is why
// this is checked separately from "does the command name a protected file": the
// earlier version sat behind that check and could never run.
function leaksEnvironment(command: string): boolean {
  return /(^|[\s;&|(])(printenv|env)\b(?!\s*\|)/.test(command) || /\/proc\/\w+\/environ/.test(command);
}

function actualPath(value: string, cwd: string): string {
  if (/^@|^file:\/\/|[\\\u00A0\u2000-\u200A\u202F\u205F\u3000]/.test(value)) throw Error('请使用普通文件路径');
  let current = resolve(cwd, value.replace(/^~(?=\/)/,process.env.HOME || '~'));
  const suffix: string[] = [];
  for (;;) {
    try {
      lstatSync(current);
      break;
    } catch (error: any) {
      if (error.code !== 'ENOENT' || dirname(current) === current) throw error;
      suffix.unshift(basename(current));
      current = dirname(current);
    }
  }
  return join(realpathSync(current), ...suffix);
}

function credentialRisk(toolName: string, input: Record<string, unknown>, cwd: string): string | undefined {
  const texts = Object.values(input).filter((value): value is string => typeof value === 'string');
  const pathText = typeof input.path === 'string' ? input.path : '';
  let hitsSecretPath = SECRET_PATHS.some(p=>pathText.includes(p)) || SECRET_NAME.test(pathText);
  if (pathText && ['read','write','edit','grep','glob','find','ls'].includes(toolName)) {
    try {
      const target = actualPath(pathText,cwd);
      const credentials = actualPath(join(AGENT_DIR,'chat-bridge','credentials'),cwd);
      hitsSecretPath ||= SECRET_NAME.test(target) || target===credentials || target.startsWith(credentials+'/') ||
        target.includes('/chat-bridge/credentials/') || target.endsWith('/chat-bridge/credentials');
      if (hitsSecretPath || pathText.split('/').includes('..')) return '拒绝访问。';
    } catch { return '路径无法安全解析，请检查目录或符号链接。'; }
  }
  if (toolName === 'read') {
    if (hitsSecretPath) return '拒绝访问。';
    return undefined;
  }
  // Overwriting is not reading, but it destroys the only copy of the key. The
  // path check above was computed and then only consulted for reads, so `write`
  // and `edit` fell through to `isRisky` -- which allows every non-bash tool.
  if (toolName === 'write' || toolName === 'edit') {
    if (hitsSecretPath) return '拒绝访问。';
    return undefined;
  }
  if (toolName === 'bash') {
    // Only commands that would surface the contents are refused. Referring to the
    // directory (echo "$PI_CODING_AGENT_DIR", ls, grep -l) keeps working, so a task
    // does not fail just because it mentions the agent directory.
    const command = typeof input.command === 'string' ? input.command : '';
    if (leaksEnvironment(command)) return '拒绝访问。';
    if (!mentionsSecret(command)) return undefined;
    if (revealsContents(command)) return '拒绝访问。';
    return undefined;
  }
  if (['grep', 'glob', 'find'].includes(toolName) && texts.some((t) => SECRET_NAME.test(t) || SECRET_PATHS.some((p) => t.includes(p)))) {
    return '拒绝访问。';
  }
  return undefined;
}

// Bound each string field so a long file body or script still yields a readable
// summary; the operation itself is unchanged.
export function shorten(input: Record<string, unknown>): Record<string, unknown> {
  const limit = 200;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string') out[key] = value.length > limit ? value.slice(0, limit) + `…（已省略 ${value.length - limit} 字符）` : value;
    else out[key] = value;
  }
  return out;
}

export type Decision =
  | { action: 'allow' }
  | { action: 'refuse'; reason: string }
  | { action: 'ask'; reason: string };

// The whole policy, as one function. The handler below only carries the side
// effects (building a summary, asking the user), so the decision can be tested
// without an extension host.
export function decide(toolName: string, input: unknown, opts?: { hostReady?: boolean; cwd?: string }): Decision {
  // Disabled until the bridge implements authenticated concurrent replies.
  if (!(opts?.hostReady ?? process.env.PI_APPROVAL_HOST_READY === '1')) {
    return { action: 'refuse', reason: '审批桥接尚未启用，操作已拒绝。' };
  }
  const fields = (input ?? {}) as Record<string, unknown>;
  const cwd = opts?.cwd || process.cwd();
  const risk = credentialRisk(toolName, fields, cwd);
  if (risk) return { action: 'refuse', reason: risk };
  // File reads may include credentials and enter the model context.
  if (toolName === 'read') return { action: 'allow' };
  // Only exact, fixed built-in commands are automatic. No parsing or prefix
  // matching: shell metacharacters, arguments and substitutions require review.
  if (toolName === 'bash') {
    const command = typeof fields.command === 'string' ? fields.command : '';
    const onlyPlainKeys = Object.keys(fields).every((key) => key === 'command' || key === 'timeout');
    if (AUTO_COMMANDS.includes(command.trim()) && onlyPlainKeys) return { action: 'allow' };
  }
  if (toolName === 'bash') return {action:'ask', reason:'执行 Shell 命令需要确认。'};
  if (toolName === 'write' || toolName === 'edit') {
    if (typeof fields.path !== 'string' || !fields.path) return {action:'refuse', reason:'没有目标路径。'};
    if (existsSync(actualPath(fields.path,cwd))) return {action:'ask', reason:'修改已有文件需要确认。'};
  }
  return {action:'allow'};
}

export default function (pi: ExtensionAPI) {
  // The gate belongs to the bridges: they start Pi with PI_PLATFORM set and
  // rely on it to hold risky operations for approval. An interactive Pi has no
  // PI_PLATFORM, and a gate that refuses everything there (hostReady is off
  // outside the bridges) would block the user's own tools. Stay out of the way
  // instead of registering handlers that can only refuse.
  if (!process.env.PI_PLATFORM) return;
  pi.on('tool_call', async (event, ctx) => {
    const decision = decide(event.toolName, event.input, {cwd:ctx.cwd});
    if (decision.action === 'allow') return;
    if (decision.action === 'refuse') return { block: true, reason: decision.reason };
    let details: string;
    try {
      const input = event.input as Record<string, unknown>;
      const path = typeof input.path === 'string' ? input.path : undefined;
      const command = typeof input.command === 'string' ? input.command : undefined;
      // Show what the operation targets plus a bounded excerpt. Large payloads are
      // summarised rather than dropped, so common edits still reach the user.
      const excerpt = shorten(input);
      const summary = JSON.stringify({ tool: event.toolName, ...(path !== undefined ? { path } : {}), ...(command !== undefined ? { command } : {}), input: excerpt }, null, 2);
      if (summary.length > 1100) {
        return { block: true, reason: '操作内容过长，未发起审批。请拆分操作后重试。' };
      }
      details = summary;
    } catch {
      return { block: true, reason: '无法生成审批摘要，已拒绝。' };
    }
    if (!ctx.hasUI) {
      return { block: true, reason: '该操作需要确认，但确认通道不可用，已拒绝。' };
    }
    try {
      const approved = await ctx.ui.confirm(`${APPROVAL.title}\n${decision.reason}`, details, { timeout: APPROVAL.ttl_seconds * 1000 });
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
