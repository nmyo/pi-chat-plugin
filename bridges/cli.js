#!/usr/bin/env node
'use strict';
// Entry point for `pi-chat-bridge <command>`.
//
// Each platform stays a separate process so one failing bridge cannot take the
// other down; this wrapper only chooses which one to run and keeps the exit code.
//
// Commands fall into two groups. `telegram`, `qq` and `status` run the service.
// `doctor`, `init`, `selftest` and `check` exist for whoever sets the host up,
// which may be an agent: they print JSON on request, never prompt, and report
// what to do about each failure instead of only that it failed.
const {spawn} = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {config, readSettings} = require('../lib/config');
const diagnose = require('../lib/diagnose');

const ROOT = path.join(__dirname, '..');

// Every option is spelled out because a caller is often not a person reading a
// terminal: `--json` is the contract, the text output is for humans.
const USAGE = `pi-chat-bridge <command> [options]

Run the bridges:
  telegram              Run the Telegram bridge
  qq                    Run the QQ bridge
  weixin                Run the Weixin bridge
  weixin-login          Bind Weixin with a QR code
  status                Print the system status report

Set up and verify (safe to run repeatedly, never prompts):
  doctor                Report every readiness check; --json for machines
  init [--force]        Write pi-defaults.json and platforms.json skeletons
  check                 Run the test suite in a checkout, the checks otherwise
  selftest              Start each configured bridge briefly and confirm it stays up

Options:
  --json                Machine-readable output (doctor, init, selftest)
  --platform <name>     Limit doctor/selftest to telegram, qq or weixin (repeatable)
  --config <path>       Path to platforms.json (same as PI_PLATFORM_CONFIG)
  --defaults <path>     Path to pi-defaults.json (same as PI_DEFAULTS_FILE)
  --force               Overwrite existing files in init
  --timeout <seconds>   How long selftest waits for a bridge to settle (default 8)
  -h, --help            Show this help

Environment:
  PI_PLATFORM_CONFIG    platforms.json (default /etc/pi-chat-bridge/platforms.json)
  PI_DEFAULTS_FILE      pi-defaults.json (default ./pi-defaults.json)
  PI_BRIDGE_STATE_DIR   sessions and state (default /var/lib/pi-chat-bridge)

Exit codes: 0 ok, 1 problems found or bad usage.`;

function parseArgs(argv) {
  const options = {json: false, platforms: [], force: false, timeout: 8};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} 需要一个值`);
      return value;
    };
    switch (arg) {
      case '--json': options.json = true; break;
      case '--force': options.force = true; break;
      case '--platform': options.platforms.push(next()); break;
      case '--config': process.env.PI_PLATFORM_CONFIG = next(); break;
      case '--defaults': process.env.PI_DEFAULTS_FILE = next(); break;
      case '--state': process.env.PI_BRIDGE_STATE_DIR = next(); break;
      case '--timeout': {
        const value = Number(next());
        if (!Number.isFinite(value) || value <= 0) throw new Error('--timeout 需要正数秒');
        options.timeout = value;
        break;
      }
      case '-h': case '--help': options.help = true; break;
      default:
        if (arg.startsWith('-')) throw new Error(`未知选项 ${arg}`);
        options.command = arg;
    }
  }
  return options;
}

function run(command, args, env) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {cwd: ROOT, stdio: 'inherit', env: {...process.env, ...env}});
    child.on('error', (error) => {
      console.error(`Failed to start ${command}: ${error.message}`);
      resolve(1);
    });
    child.on('exit', (code, signal) => resolve(signal ? 1 : (code ?? 1)));
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
      process.on(signal, () => child.kill(signal));
    }
  });
}

// `check` has to mean the same thing in a checkout and in an installed copy. A
// checkout ships check.sh and the suite; a published copy ships neither, so
// running check.sh there failed with "cannot open".
function checkCommand(options) {
  if (fs.existsSync(path.join(ROOT, 'check.sh'))) {
    return run('/bin/sh', [path.join(ROOT, 'check.sh')]);
  }
  const result = diagnose.report({platforms: options.platforms});
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(diagnose.render(result.items));
  }
  return result.ok ? 0 : 1;
}

function doctorCommand(options) {
  const result = diagnose.report({platforms: options.platforms});
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(diagnose.render(result.items));
    if (result.needs_human.length) {
      console.log('\n需要人来做的：' + result.needs_human.join(', '));
      console.log('这些是账号凭据，agent 无法代替申请；代填也应由人写入文件，不要经过对话。');
    }
  }
  return result.ok ? 0 : 1;
}

// `init` writes the two files a host needs before a bridge can start. It never
// invents credentials: those keys are written as paths for a person to fill in,
// because an agent that guesses a token produces a bridge that fails later with
// a worse message.
function initCommand(options) {
  const planned = [];
  const defaultsPath = process.env.PI_DEFAULTS_FILE || path.join(ROOT, 'pi-defaults.json');
  const platformPath = config.platformConfig;

  const piCli = ['/root/.pi/agent/bin/pi', '/usr/local/bin/pi', '/usr/bin/pi']
    .find((candidate) => { try { return fs.statSync(candidate).isFile(); } catch { return false; } });
  const defaults = {
    node: process.execPath,
    cli: piCli || '',
    work_dir: os.homedir(),
    agent_dir: process.env.PI_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'),
    provider: '',
    model: '',
    models: {},
  };
  const platforms = {
    telegram: {
      user_id: 0,
      token_file: path.join(path.dirname(platformPath), 'telegram-token'),
      session_dir: path.join(config.stateDir, 'sessions'),
    },
  };

  const write = (target, value, mode) => {
    const exists = fs.existsSync(target);
    if (exists && !options.force) {
      planned.push({path: target, written: false, reason: '已存在，未覆盖（加 --force 才覆盖）'});
      return;
    }
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, JSON.stringify(value, null, 2) + '\n', {mode: mode ?? 0o644});
    if (mode) fs.chmodSync(target, mode);
    planned.push({path: target, written: true, replaced: exists});
  };

  try {
    write(defaultsPath, defaults);
    // platforms.json can name user IDs and session paths, so keep it 0600.
    write(platformPath, platforms, 0o600);
  } catch (error) {
    planned.push({path: 'init', written: false, reason: error.message});
  }

  const result = {ok: planned.every((item) => item.written), files: planned};
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const item of planned) {
      console.log(`${item.written ? '写入' : '跳过'}  ${item.path}${item.reason ? `（${item.reason}）` : ''}`);
    }
    const todo = [];
    if (!defaults.cli) todo.push('在 pi-defaults.json 里填 cli（Pi 的可执行文件路径）');
    todo.push('把 bot token 写进 platforms.json 指向的 token_file，权限 600');
    todo.push('把 telegram.user_id 改成你的数字用户 ID');
    console.log('\n接下来：\n- ' + todo.join('\n- '));
    console.log('\n完成后运行：pi-chat-bridge doctor --json');
  }
  return result.ok ? 0 : 1;
}

// `selftest` is the only command that answers "does it actually run". doctor
// checks files; a bridge can pass every file check and still exit immediately
// because a token is rejected by the platform. Starting it for a few seconds and
// watching for an early exit catches that class of failure without a real message.
async function selftestCommand(options) {
  let settings;
  try { settings = readSettings(); } catch { settings = {}; }
  const platforms = options.platforms.length ? options.platforms : ['telegram', 'qq', ...(settings.weixin ? ['weixin'] : [])];
  const entries = [];
  for (const platform of platforms) {
    if (!['telegram', 'qq', 'weixin'].includes(platform)) {
      entries.push({platform, started: false, reason: `未知平台 ${platform}`});
      continue;
    }
    if (platform === 'weixin' && settings.weixin?.state_dir && fs.existsSync(path.join(settings.weixin.state_dir, 'bridge.lock'))) {
      entries.push({platform, started: false, reason: '微信状态目录中存在桥接锁；请先确认服务已停止并检查残留锁，再运行自检'});
      continue;
    }
    const script = platform === 'telegram'
      ? [config.python, path.join(ROOT, 'bridges', 'telegram.py')]
      : [config.node, path.join(ROOT, 'bridges', platform === 'weixin' ? 'weixin.js' : 'qq.js')];
    if (!fs.existsSync(script[1])) {
      entries.push({platform, started: false, reason: `缺少 ${script[1]}`});
      continue;
    }
    const result = await startBriefly(script, options.timeout);
    entries.push({platform, ...result});
  }
  const ok = entries.every((entry) => entry.started);
  if (options.json) {
    console.log(JSON.stringify({ok, platforms: entries}, null, 2));
  } else {
    for (const entry of entries) {
      if (entry.started) {
        console.log(`ok    ${entry.platform}  启动后 ${entry.seconds} 秒仍在运行`);
      } else {
        console.log(`FAIL  ${entry.platform}  ${entry.reason}`);
        if (entry.stderr) console.log(`      ${entry.stderr.split('\n').slice(0, 3).join('\n      ')}`);
      }
    }
  }
  return ok ? 0 : 1;
}

// A bridge that is going to fail does so almost immediately: a missing config, a
// rejected token, a bad interpreter. Waiting a few seconds is enough to separate
// "running" from "crashed", and it leaves no process behind.
function startBriefly([command, script], timeoutSeconds) {
  return new Promise((resolve) => {
    const child = spawn(command, [script], {cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe']});
    let stderr = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Ask politely, then insist: a bridge that ignores SIGTERM must not be
      // left polling the platform after the self-test returns.
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      const force = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, 3000);
      force.unref();
      resolve(value);
    };
    const timer = setTimeout(() => finish({started: true, seconds: timeoutSeconds}), timeoutSeconds * 1000);
    timer.unref();
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.stdout.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => finish({started: false, reason: `启动失败：${error.message}`}));
    child.on('exit', (code, signal) => finish({
      started: false,
      reason: signal ? `被信号 ${signal} 结束` : `启动后立即退出，退出码 ${code}`,
      stderr: stderr.trim(),
    }));
  });
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error('\n' + USAGE);
    return 1;
  }
  const command = options.command;
  if (options.help || !command || command === 'help') {
    console.log(USAGE);
    return command || options.help ? 0 : 1;
  }

  // `--config`/`--defaults` changed the environment, so config must be re-read.
  // lib/config reads the platform path at load time; the diagnose module reads it
  // per call, which is why the option is applied before any command runs.
  switch (command) {
    case 'doctor': return doctorCommand(options);
    case 'init': return initCommand(options);
    case 'selftest': return selftestCommand(options);
    case 'check': return checkCommand(options);
    case 'status': return run(config.python, [path.join(ROOT, 'shared', 'status.py')]);
    case 'weixin-login': return run(config.node, [path.join(ROOT, 'bridges', 'weixin-login.js')]);
    case 'telegram': case 'qq': case 'weixin': {
      // A published copy has no pi-defaults.json until the host is set up;
      // failing here explains what to do instead of letting the bridge fail later.
      const defaults = process.env.PI_DEFAULTS_FILE || path.join(ROOT, 'pi-defaults.json');
      if (!fs.existsSync(defaults)) {
        console.error(`Missing ${defaults}. Run pi-chat-bridge init, or copy pi-defaults.example.json and edit it for this host.`);
        return 1;
      }
      return command === 'telegram'
        ? run(config.python, [path.join(ROOT, 'bridges', 'telegram.py')])
        : run(config.node, [path.join(ROOT, 'bridges', command === 'weixin' ? 'weixin.js' : 'qq.js')]);
    }
    default:
      console.error(`Unknown command: ${command}`);
      console.error('\n' + USAGE);
      return 1;
  }
}

main().then((code) => { process.exitCode = code; });
