'use strict';
// Installing the extension is what registers commands; reading its source only
// proves the text is there, not that the call happens. Everything below goes
// through the real entry point with a stub host, so a registration that is dead
// code, or a hook that stops being reachable, fails here.
//
import assert from 'node:assert/strict';
import {mkdtemp, copyFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const dir = await mkdtemp(join(tmpdir(), 'wiring-'));
// Load the actual entry point with a stub host.
await copyFile(join(ROOT, 'extensions/session-manager.mjs'), join(dir, 'session-manager.mjs'));
const {default: install} = await import(join(dir, 'session-manager.mjs'));

const memoryFile = join(dir, 'memory.json');
process.env.PI_MEMORY_FILE = memoryFile;

function host() {
  const hooks = {};
  const commands = new Map();
  const warnings = [];
  const notices = [];
  return {
    hooks, commands, warnings, notices,
    pi: {
      on: (name, fn) => { hooks[name] = fn; },
      registerCommand: (name, spec) => { commands.set(name, spec); },
      setModel: async () => {},
    },
  };
}

const first = host();
install(first.pi);

// 1. Registration actually happens for every command the catalog says is Pi's.
assert.deepEqual(
  [...first.commands.keys()].sort(),
  ['schedule'],
  'the extension registers exactly the pi-owned commands',
);
// Removed on request: it listed session files on the host, and /new already covers the
// one thing chat needs from that directory. Re-registering it would surface a command
// the bridges no longer advertise.
assert.equal(first.commands.has('sessions'), false, '/sessions stays out of the chat surface');
for (const [name, spec] of first.commands) {
  assert.equal(typeof spec.handler, 'function', `${name} has a handler`);
}
// /new and /model are bridge commands: Pi's own versions are interactive-mode only,
// so over RPC the bridge asks the child for the switch itself.
assert.equal(first.commands.has('new'), false, '/new must not be registered as an extension command');
assert.equal(first.commands.has('model'), false, '/model must not shadow the built-in interactive command');
assert.equal(typeof first.hooks['before_agent_start'], 'function', 'the identity hook is installed');
assert.equal(typeof first.hooks['model_select'], 'function');

// 2. Existing memory data is left untouched and never injected.
await writeFile(memoryFile, JSON.stringify([{id: 'a1b2c3d4', text: '用户偏好简短回答'}]));
const ctx = {model: {provider: 'ccproxy', id: 'm', input: ['text']}, ui: {notify() {}}, logger: {warn() {}}};
const injected = await first.hooks['before_agent_start']({systemPrompt: 'BASE', prompt: 'hi'}, ctx);
assert.ok(injected.systemPrompt.startsWith('BASE'), 'the base prompt is preserved');
assert.ok(!injected.systemPrompt.includes('用户偏好简短回答'), 'old memory is not injected');
assert.equal(injected.message, undefined, 'memory must not be returned as a message');
assert.equal(injected.customType, undefined, 'a customType would store the block in the session');
assert.deepEqual(Object.keys(injected).sort(), ['systemPrompt'], 'nothing but the prompt is returned');


console.log('test_extension_wiring: ok');
