'use strict';
// Pi's own slash commands (/new, /model, /compact, /reload ...) are built into the
// terminal UI: they are not extension commands and no RPC command runs them. Reading
// that list here is what keeps a plugin command from silently taking one of those
// names -- `/new` was registered by an extension and the only symptom was a warning
// nobody sees outside the interactive terminal.
//
// Only Pi's published source is read, never a running child: the list is static per
// installed version.
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {config} = require('./config');

// A managed install keeps one directory per version and `current-version` names the
// one in use; `current` covers installs that only keep a symlink.
function packageDir(agentDir = config.agentDir) {
  const install = path.join(agentDir, 'install');
  const candidates = [];
  try {
    const version = fs.readFileSync(path.join(install, 'current-version'), 'utf8').trim();
    if (version) candidates.push(path.join(install, 'releases', version, 'node_modules', '@earendil-works', 'pi-coding-agent'));
  } catch { /* not a managed install */ }
  try { candidates.push(fs.realpathSync(path.join(install, 'current'))); } catch { /* no symlink */ }
  return candidates.find(dir => fs.existsSync(path.join(dir, 'dist', 'core', 'slash-commands.js')));
}

// `[]` means "could not read the list", never "Pi has none": a caller that treated
// those the same would pass every collision check on a host where Pi is elsewhere.
async function builtinCommands(agentDir) {
  const dir = packageDir(agentDir);
  if (!dir) return [];
  try {
    const module = await import(pathToFileURL(path.join(dir, 'dist', 'core', 'slash-commands.js')).href);
    return (module.BUILTIN_SLASH_COMMANDS || []).map(({name, description}) => ({name, description}));
  } catch (error) {
    process.stderr.write(`[pi-commands] 读不到 Pi 内置命令：${error instanceof Error ? error.message : String(error)}\n`);
    return [];
  }
}

module.exports = {builtinCommands, packageDir};
