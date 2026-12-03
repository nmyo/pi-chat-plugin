'use strict';
// Installing the extension is what registers commands; reading its source only
// proves the text is there, not that the call happens. Everything below goes
// through the real entry point with a stub host, so a registration that is dead
// code, or a hook that stops being reachable, fails here.
//
// The memory invariant is the reason this file exists: the block must be returned
// in `systemPrompt` and nowhere else. Returning it as a message stores a copy in
// the session, where it survives /forget and is re-sent every turn.
import assert from 'node:assert/strict';
import {mkdtemp, copyFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const dir = await mkdtemp(join(tmpdir(), 'wiring-'));
// The extension imports its sibling by name, so both files move together. The
// entry point is renamed to .mts the way the other extension tests load it.
await copyFile(join(ROOT, 'extensions/memory.ts'), join(dir, 'memory.ts'));
await copyFile(join(ROOT, 'extensions/session-manager.ts'), join(dir, 'session-manager.mts'));
const {default: install} = await import(join(dir, 'session-manager.mts'));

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
  ['aimodel', 'forget', 'memory', 'new', 'remember', 'schedule', 'sessions'],
  'the extension registers exactly the pi-owned commands',
);
for (const [name, spec] of first.commands) {
  assert.equal(typeof spec.handler, 'function', `${name} has a handler`);
}
// /new needs the replacement context to report the new session, not the old one.
assert.equal(typeof first.hooks['before_agent_start'], 'function', 'the identity/memory hook is installed');
assert.equal(typeof first.hooks['model_select'], 'function');

// 2. A stored memory is injected, and only through the system prompt.
await writeFile(memoryFile, JSON.stringify([{id: 'a1b2c3d4', text: '用户偏好简短回答'}]));
const ctx = {model: {provider: 'ccproxy', id: 'm', input: ['text']}, ui: {notify() {}}, logger: {warn() {}}};
const injected = await first.hooks['before_agent_start']({systemPrompt: 'BASE', prompt: 'hi'}, ctx);
assert.ok(injected.systemPrompt.startsWith('BASE'), 'the base prompt is preserved');
assert.match(injected.systemPrompt, /\[长期记忆\]/);
assert.ok(injected.systemPrompt.includes('- [a1b2c3d4] 用户偏好简短回答'), 'the entry reaches the model');
assert.equal(injected.message, undefined, 'memory must not be returned as a message');
assert.equal(injected.customType, undefined, 'a customType would store the block in the session');
assert.deepEqual(Object.keys(injected).sort(), ['systemPrompt'], 'nothing but the prompt is returned');

// 3. Deleting the file takes effect on the very next turn, with no copy left over.
await rm(memoryFile);
const afterForget = await first.hooks['before_agent_start']({systemPrompt: 'BASE', prompt: 'hi'}, ctx);
assert.ok(!afterForget.systemPrompt.includes('[长期记忆]'), 'a deleted memory is gone next turn');

// 4. A corrupt file warns once and injects nothing, rather than looking empty.
await writeFile(memoryFile, '{not json');
const warnCtx = {model: undefined, ui: {notify: (text, level) => first.notices.push([text, level])}, logger: {warn: (text) => first.warnings.push(text)}};
const corrupt = await first.hooks['before_agent_start']({systemPrompt: 'BASE', prompt: 'hi'}, warnCtx);
assert.ok(!corrupt.systemPrompt.includes('[长期记忆]'), 'nothing is injected from a corrupt file');
assert.equal(first.warnings.length, 1, 'the problem is reported once');
assert.ok(first.warnings[0].includes(memoryFile), 'the warning names the file');
assert.equal(first.notices.length, 1, 'the user is told once');
assert.equal(first.notices[0][1], 'warning');
// The same corruption on the next turn is not repeated; a different one is.
await first.hooks['before_agent_start']({systemPrompt: 'BASE', prompt: 'hi'}, warnCtx);
assert.equal(first.warnings.length, 1, 'the same problem is not warned about twice');

// 5. PI_MEMORY_FILE unset is a configuration problem, not silence.
const unset = host();
install(unset.pi);
const saved = process.env.PI_MEMORY_FILE;
delete process.env.PI_MEMORY_FILE;
const noFile = {model: undefined, ui: {notify: (text) => unset.notices.push(text)}, logger: {warn: (text) => unset.warnings.push(text)}};
await unset.hooks['before_agent_start']({systemPrompt: 'BASE', prompt: 'hi'}, noFile);
process.env.PI_MEMORY_FILE = saved;
assert.equal(unset.warnings.length, 1, 'an unset memory file is reported, not ignored');
assert.match(unset.warnings[0], /PI_MEMORY_FILE/);

console.log('test_extension_wiring: ok');
