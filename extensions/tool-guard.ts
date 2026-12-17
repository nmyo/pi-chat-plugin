import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { lstatSync, realpathSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';

// This application-level guard is not an OS privilege boundary.
// The launcher sets PI_AGENT_DIR from the same config the bridges use; the
// fallback keeps the extension usable when loaded standalone.
const AGENT_DIR = (process.env.PI_AGENT_DIR || '/root/.pi/agent').replace(/\\/g, '/');
const SECRET_FILES = ['auth.json', 'models.json', 'models-store.json'];
const SECRET_PATHS = [...SECRET_FILES.map((name) => AGENT_DIR + '/' + name), AGENT_DIR + '/chat-bridge/credentials'];
// Names may be split or interpolated, so match the file name shape too.
const SECRET_NAME = /(auth|models|models-store)["'\s+]*\.?["'\s+]*json|PI_CODING_AGENT_DIR/i;

const sensitive=/(?:^|[\s/'"=])(?:\.env(?:\.[\w-]+)?|\.ssh|\.gnupg|\.aws|\.netrc|\.npmrc|id_rsa|shadow|credentials|platforms\.json|[^/\s]+\.(?:pem|key|p12))(?:$|[\s/'"])/i;
const secret=/(?:bearer\s+\S+|(?:password|api[_-]?key|secret|token)["']?\s*[:=]\s*["']?[^\s]{6,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-[\w-]{16,})/i;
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
      if (sensitive.test(target) || /\/proc\/[^/]+\/environ$/.test(target) || target.includes('/bridge-review/')) return '禁止访问敏感路径。';
      if (['edit','write'].includes(toolName) && /\/(?:tool-guard\.ts|pi-launch\.js)$/.test(target)) return '禁止直接修改保护组件。';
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
    if (sensitive.test(command) || command.includes('/bridge-review/') || leaksEnvironment(command)) return '拒绝访问。';
    if (!mentionsSecret(command)) return undefined;
    if (revealsContents(command)) return '拒绝访问。';
    return undefined;
  }
  if (['grep', 'glob', 'find'].includes(toolName) && texts.some((t) => SECRET_NAME.test(t) || SECRET_PATHS.some((p) => t.includes(p)))) {
    return '拒绝访问。';
  }
  return undefined;
}

export function decide(toolName: string, input: unknown, opts?: { cwd?: string }) {
  if (secret.test(JSON.stringify(input ?? {}))) return {action:'refuse', reason:'禁止传递敏感凭据。'};
  const fields = (input ?? {}) as Record<string, unknown>;
  const cwd = opts?.cwd || process.cwd();
  const risk = credentialRisk(toolName, fields, cwd);
  if (risk) return { action: 'refuse', reason: risk };
  return {action:'allow'};
}

export default function (pi: ExtensionAPI) {
  if (!process.env.PI_PLATFORM) return;
  pi.on('tool_call', (event,ctx) => {
    if (process.env.PI_QQ_GROUP === '1') return {block:true,reason:'群聊禁用工具。'};
    const result=decide(event.toolName,event.input,{cwd:ctx.cwd});
    if (result.action==='refuse') return {block:true,reason:result.reason};
  });
  pi.on('user_bash', async () => ({
    result: { output: '直接执行命令已禁用。', exitCode: 1, cancelled: false, truncated: false },
  }));
}
