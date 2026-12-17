'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const minimum = require('../package.json').engines.node.slice(2);

function checkVersion(version = process.versions.node) {
  const actual = version.split('.').map(Number);
  const required = minimum.split('.').map(Number);
  for (let i = 0; i < required.length; i++) {
    if (actual[i] > required[i]) return;
    if (actual[i] !== required[i]) throw Error(`需要 Node.js >= ${minimum}，当前为 ${version}`);
  }
}

// Match the Pi launcher. Keep the symlink path, not process.execPath (realpath).
function resolveNode(env = process.env) {
  if (env.PI_NODE?.trim()) return env.PI_NODE.trim();
  const data = env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share');
  const dirs = [path.join(data, 'pi-node/current/bin'), ...(env.PATH || '').split(path.delimiter)];
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, 'node');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* Not installed here. */ }
  }
  throw Error('未找到 node，请检查 PATH 或设置 PI_NODE');
}

module.exports = {checkVersion, resolveNode};
