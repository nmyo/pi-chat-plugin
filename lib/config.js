'use strict';
// One place where every deployment-specific location is resolved.
//
// The package must not hard-code the author's host: a published copy is installed
// somewhere else, under a different user, with its own PID 1 tooling. Each value
// can be overridden with an environment variable, and the defaults match a
// conventional install (/etc/pi-chat-bridge, /var/lib/pi-chat-bridge) so a plain
// checkout still runs on the machine it was written for.
const path = require('path');

const ROOT = path.join(__dirname, '..');

function envPath(name, fallback) {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : fallback;
}

// A host that already ran the pre-rename layout keeps working; the published
// default is the new name. An explicit environment variable always wins.
const fs = require('fs');
const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };
const legacy = '/etc/pi-telegram';
const legacyState = '/var/lib/pi-telegram';

const config = {
  // Where platforms.json lives. PI_BRIDGE_CONFIG carries the JSON itself, so a
  // container can inject it without writing a file.
  platformConfig: envPath('PI_PLATFORM_CONFIG',
    exists(path.join(legacy, 'platforms.json')) ? path.join(legacy, 'platforms.json') : '/etc/pi-chat-bridge/platforms.json'),
  // Scheduler and session state written by the extensions.
  stateDir: envPath('PI_BRIDGE_STATE_DIR', exists(legacyState) ? legacyState : '/var/lib/pi-chat-bridge'),
  // Downloaded attachments, one subdirectory per platform. Derived from stateDir
  // below so an overridden state directory never leaves uploads behind in the
  // legacy location.
  uploadsDir: null,
  // Pi's own agent directory, which holds the credentials the gate protects.
  agentDir: envPath('PI_AGENT_DIR', '/root/.pi/agent'),
  // Node used to run Pi and the QQ bridge. Defaults to the running interpreter.
  node: envPath('PI_NODE', process.execPath),
  // Python used for shared helpers.
  python: envPath('PI_PYTHON', '/usr/bin/python3'),
};

config.uploadsDir = envPath('PI_BRIDGE_UPLOADS_DIR', path.join(config.stateDir, 'uploads'));
config.modelStateFile = envPath('PI_MODEL_STATE_FILE', path.join(config.stateDir, 'model-state.json'));
config.memoryFile = envPath('PI_MEMORY_FILE', path.join(config.stateDir, 'memory.json'));
config.scheduleDir = envPath('PI_SCHEDULE_DIR', path.join(config.stateDir, 'schedule'));
config.uploadsFor = (platform) => path.join(config.uploadsDir, platform);

// A platform record may come from a file or from PI_BRIDGE_CONFIG.
// Both bridges call this before they can do anything, so a missing or malformed
// file must explain the next step instead of surfacing a Node stack trace: that
// is unreadable for a person and a dead end for an agent setting the host up.
function readSettings() {
  const fs = require('fs');
  const inline = process.env.PI_BRIDGE_CONFIG;
  const source = inline ? 'PI_BRIDGE_CONFIG' : config.platformConfig;
  const text = inline || (() => {
    try {
      return fs.readFileSync(config.platformConfig, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new Error(`找不到平台配置文件 ${config.platformConfig}。`
          + '请创建它并填入账号与会话目录，或用 PI_BRIDGE_CONFIG 直接传 JSON。'
          + '字段说明见 docs/deployment.md 第 3 节。');
      }
      throw new Error(`读不了平台配置文件 ${config.platformConfig}：${error.message}`);
    }
  })();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`平台配置 ${source} 不是合法 JSON：${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`平台配置 ${source} 必须是一个 JSON 对象，例如 {"telegram": {...}, "qq": {...}}。`);
  }
  return parsed;
}

module.exports = {ROOT, config, readSettings};
