#!/usr/bin/env node
'use strict';
// Entry point for `npx pi-chat-bridge <command>`.
//
// Each platform stays a separate process so one failing bridge cannot take the
// other down; this wrapper only chooses which one to run and keeps the exit code.
const {spawn} = require('child_process');
const fs = require('fs');
const path = require('path');
const {config} = require('../lib/config');

const ROOT = path.join(__dirname, '..');

function usage() {
  console.log(`pi-chat-bridge <command>

  telegram   Run the Telegram bridge
  qq         Run the QQ bridge
  status     Print the shared status report
  check      Verify the local installation

Configuration:
  PI_PLATFORM_CONFIG   platforms.json (default /etc/pi-chat-bridge/platforms.json)
  PI_DEFAULTS_FILE     pi-defaults.json (default ./pi-defaults.json)
  PI_BRIDGE_STATE_DIR  sessions and state (default /var/lib/pi-chat-bridge)

Copy pi-defaults.example.json to pi-defaults.json and set node, cli, work_dir and
agent_dir for this host before the first run.`);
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

async function main() {
  const command = process.argv[2];
  if (!command || ['-h', '--help', 'help'].includes(command)) {
    usage();
    return command ? 0 : 1;
  }
  // A published copy has no pi-defaults.json until the installer creates one;
  // failing here explains what to do instead of letting the bridge fail later.
  const defaults = process.env.PI_DEFAULTS_FILE || path.join(ROOT, 'pi-defaults.json');
  if (command !== 'status' && command !== 'check' && !fs.existsSync(defaults)) {
    console.error(`Missing ${defaults}. Copy pi-defaults.example.json to pi-defaults.json and edit it for this host.`);
    return 1;
  }
  switch (command) {
    case 'telegram':
      return run(config.python, [path.join(ROOT, 'bridges', 'telegram.py')]);
    case 'qq':
      return run(config.node, [path.join(ROOT, 'bridges', 'qq.js')]);
    case 'status':
      return run(config.python, [path.join(ROOT, 'shared', 'status.py')]);
    case 'check':
      return run('/bin/sh', [path.join(ROOT, 'check.sh')]);
    default:
      console.error(`Unknown command: ${command}`);
      usage();
      return 1;
  }
}

main().then((code) => { process.exitCode = code; });
