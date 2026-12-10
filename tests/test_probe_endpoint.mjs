'use strict';
// Exercises the endpoint probe against the real socket stack: one listener we open
// here, one port we know is closed, and the two "nothing to probe" cases.
import assert from 'node:assert/strict';
import net from 'node:net';
import {mkdtemp, copyFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
// A .mts copy loads as ESM even though the package has no "type": "module".
const dir = await mkdtemp(join(tmpdir(), 'probe-'));
const modulePath = join(dir, 'session-manager.mts');
await copyFile(join(ROOT, 'extensions/session-manager.ts'), modulePath);

const {probeEndpoint, probeProvider} = await import(modulePath);

function listen() {
  return new Promise(resolve => {
    const server = net.createServer(socket => socket.destroy());
    server.listen(0, '127.0.0.1', () => resolve({server, port: server.address().port}));
  });
}

const {server, port} = await listen();
assert.equal(await probeEndpoint(`http://127.0.0.1:${port}/v1`), 'reachable', 'an open port is reachable');
server.close();
await new Promise(resolve => server.once('close', resolve));
assert.equal(await probeEndpoint(`http://127.0.0.1:${port}/v1`), 'unreachable', 'a closed port is unreachable');

// Nothing configured means nothing to check: built-in providers are trusted, not
// reported broken.
process.env.PI_MODEL_ENDPOINTS = '';
assert.equal(await probeProvider('nowhere'), 'trusted', 'an unconfigured provider is trusted');
process.env.PI_MODEL_ENDPOINTS = '{"nowhere":"http://127.0.0.1:1/v1"}';
assert.equal(await probeProvider('nowhere'), 'unreachable', 'a configured but dead endpoint is unreachable');
process.env.PI_MODEL_ENDPOINTS = 'not json';
assert.equal(await probeProvider('nowhere'), 'trusted', 'a malformed override cannot make a provider look broken');

// A base URL can carry credentials. They must never reach the text a user sees.
process.env.PI_MODEL_ENDPOINTS = '{"nowhere":"http://user:pass@127.0.0.1:1/v1"}';
assert.equal(await probeProvider('nowhere'), 'unreachable');
assert.equal(await probeEndpoint('http://user:pass@127.0.0.1:1/v1'), 'unreachable');
assert.ok(!JSON.stringify(await probeProvider('nowhere')).includes('pass'), 'probe results carry no credentials');
assert.ok(!JSON.stringify(await probeEndpoint('http://user:pass@127.0.0.1:1/v1')).includes('pass'), 'probe results carry no credentials');

// An unparseable URL is reported as unreachable rather than throwing at the caller.
assert.equal(await probeEndpoint('not a url'), 'unreachable', 'a malformed endpoint is unreachable');
assert.equal(await probeEndpoint(''), 'unreachable', 'an empty endpoint is unreachable');

// The production source must honestly downgrade a dead endpoint, not claim success.
const source = await readFile(join(ROOT, 'extensions/session-manager.ts'), 'utf8');
assert.ok(source.includes('"trusted" | "reachable" | "unreachable"'), 'the probe is tri-state');
assert.ok(!/getProviderAuth/.test(source), 'the discarded registry fallback is gone');

// The switch moved to the bridges (/model), so the refusal must live there, in both
// copies: an extension that no longer registers /aimodel cannot speak for it.
const replies = JSON.parse(await readFile(join(ROOT, 'shared/replies.json'), 'utf8'));
assert.ok(replies.model_unreachable.includes('无法连接服务'), 'the refusal wording is shared, not per bridge');
for (const path of ['lib/model-command.js', 'lib/model_command.py']) {
  const text = await readFile(join(ROOT, path), 'utf8');
  assert.ok(text.includes('model_unreachable'), `${path} refuses an unreachable provider`);
}

console.log('endpoint probe checks passed');
