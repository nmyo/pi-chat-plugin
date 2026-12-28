// The purge script writes entries that Pi reads back on every later turn. The
// shape of those entries is Pi's, not ours, so the check asks Pi's own projection
// to read a purged session instead of asserting on the JSON we wrote.
//
// The bug this pins: an edit written as a bare content part (`{type, text}`)
// instead of `{content: [...]}` projects to `content: undefined`. The session
// loads, and then the model call dies with "content is not iterable" -- and it
// keeps dying on every subsequent turn, long after the script that wrote it.
import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const ROOT = new URL('..', import.meta.url).pathname;
const run = promisify(execFile);

function piSessionManager() {
  const relative = 'node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js';
  if (process.env.PI_SESSION_MANAGER) return process.env.PI_SESSION_MANAGER;
  const installs = [
    process.env.PI_MANAGED_INSTALL_ROOT,
    '/root/.pi/agent/install',
    '/opt/pi-runtime/pi/install',
  ].filter(Boolean);
  const candidates = [];
  for (const install of installs) {
    try {
      const version = readFileSync(join(install, 'current-version'), 'utf8').trim();
      if (version) candidates.push(join(install, 'releases', version, relative));
    } catch {}
    try {
      for (const version of readdirSync(join(install, 'releases')).sort().reverse()) {
        candidates.push(join(install, 'releases', version, relative));
      }
    } catch {}
  }
  // Older deployments installed Pi directly under the runtime directory.
  candidates.push(join('/opt/pi-telegram/runtime', relative));
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error('Pi session-manager.js not found; set PI_SESSION_MANAGER');
  return found;
}

const pi = await import(pathToFileURL(piSessionManager()).href);

// The purger decides what to hide; the fixture only has to contain one stale
// claim it refuses to keep.
const rows = [
  {type: 'session', id: 's1', version: 3, timestamp: '2026-12-01T00:00:00.000Z'},
  {type: 'message', id: 'u1', parentId: 's1', timestamp: '2026-12-01T00:00:00.000Z',
    message: {role: 'user', content: [{type: 'text', text: 'hi'}]}},
  {type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-12-01T00:00:01.000Z',
    message: {role: 'assistant', content: [{type: 'text', text: '我是 GPT-6.1-terra。'}]}},
  {type: 'message', id: 'u2', parentId: 'a1', timestamp: '2026-12-01T00:00:02.000Z',
    message: {role: 'user', content: [{type: 'text', text: '继续'}]}},
  // A tool result is replaced, never hidden: hiding it would orphan the call.
  {type: 'message', id: 'c1', parentId: 'u2', timestamp: '2026-12-01T00:00:03.000Z',
    message: {role: 'assistant', content: [
      {type: 'text', text: '查一下'},
      {type: 'toolCall', id: 't1', name: 'bash', arguments: {command: 'true'}},
    ]}},
  {type: 'message', id: 'r1', parentId: 'c1', timestamp: '2026-12-01T00:00:04.000Z',
    message: {role: 'toolResult', toolCallId: 't1', toolName: 'bash', isError: false,
      content: [{type: 'text', text: 'gpt-6.1-terra\ngpt-6.1-mini'}]}},
  // Reasoning that names a model, with a correct answer beside it: the turn keeps
  // its text and loses its thinking, which is the other replacement branch.
  {type: 'message', id: 'a2', parentId: 'r1', timestamp: '2026-12-01T00:00:05.000Z',
    message: {role: 'assistant', content: [
      {type: 'thinking', thinking: 'earlier the env said gpt-6.1-terra'},
      {type: 'text', text: '四十一'},
    ]}},
];

const dir = await mkdtemp(join(tmpdir(), 'purge-'));
const session = join(dir, 'session.jsonl');
await writeFile(session, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

await run('python3', [join(ROOT, 'prototypes/purge_stale_model_claims.py'), session]);

const entries = pi.parseSessionEntries(await readFile(session, 'utf8'));
const projection = pi.buildSessionProjection(entries);
assert.ok(projection.messages.length > 0, 'the purged session must still project messages');

// Every projected message goes to the provider, which iterates its content.
for (const message of projection.messages) {
  assert.ok(Array.isArray(message.content), `${message.role} content must be an array, got ${JSON.stringify(message.content)}`);
  assert.ok(message.content.length > 0, `${message.role} content must not be empty`);
}

// The hidden turn is gone; its neighbour survives with its text intact.
const texts = projection.messages.flatMap((message) => message.content.filter((part) => part.type === 'text').map((part) => part.text));
assert.ok(!texts.some((text) => text.includes('GPT-6.1-terra')), 'the stale claim must not reach the model');
assert.ok(texts.includes('继续'), 'unrelated turns must survive');

console.log('purge projection checks passed');
