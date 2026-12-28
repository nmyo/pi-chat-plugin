'use strict';
// The extension is the only place that knows whether the active model accepts
// images: `input` lives in models.json, which holds the API key and is on the
// protected list, so the bridges must not read it. Pi resolves the flag into
// `ctx.model.input`, and the identity line states the consequence.
//
// The defect this guards is silent: with a text-only model, the bridge forwards an
// image, Pi drops it, and the model answers by guessing. Nothing errors.
import assert from 'node:assert/strict';
import {mkdtemp, copyFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const dir = await mkdtemp(join(tmpdir(), 'identity-'));
const modulePath = join(dir, 'session-manager.mjs');
await copyFile(join(ROOT, 'extensions/session-manager.mjs'), modulePath);

const {default: install} = await import(modulePath);

// Minimal host: capture the one hook the identity line is built in.
function host() {
  const hooks = {};
  return {
    hooks,
    pi: {
      on: (name, fn) => { hooks[name] = fn; },
      registerCommand: () => {},
      setModel: async () => {},
    },
  };
}

async function identityFor(model) {
  const {hooks, pi} = host();
  install(pi);
  const event = {systemPrompt: 'BASE', prompt: 'hi'};
  const ctx = {model, ui: {notify() {}}, logger: {warn() {}}};
  const result = await hooks['before_agent_start'](event, ctx);
  const line = result.systemPrompt.split('\n').filter(l => l.startsWith('[能力]')).join('\n');
  assert.ok(line, 'a capability line is present');
  return line;
}

const textOnly = await identityFor({provider: 'ccproxy', id: 'm', input: ['text']});
assert.match(textOnly, /只接受文字输入/, 'a text-only model is told so');
assert.match(textOnly, /绝不猜测图片内容/, 'and forbidden from guessing');
assert.doesNotMatch(textOnly, /支持图片输入/, 'no image claim for a text-only model');

const vision = await identityFor({provider: 'ccproxy', id: 'm', input: ['text', 'image']});
assert.match(vision, /支持图片输入/, 'an image-capable model is told so');
assert.match(vision, /不要说看不到/, 'and told not to deny seeing it');
assert.doesNotMatch(vision, /只接受文字输入/, 'no text-only claim for a vision model');

// Pi treats an absent `input` as text-only; the line must follow Pi, not optimism.
const undeclared = await identityFor({provider: 'ccproxy', id: 'm'});
assert.match(undeclared, /只接受文字输入/, 'a model that declares nothing is treated as text-only');

const missing = await identityFor(undefined);
assert.match(missing, /只接受文字输入/, 'an unresolved model is never claimed to see images');

// The identity statement itself must still be there: the capability line is an
// addition, and dropping the model name would reintroduce the stale-identity bug.
const withIdentity = await identityFor({provider: 'ccproxy', id: 'deepseek/deepseek-v4.1-flash', input: ['text', 'image']});
const {hooks, pi} = host();
install(pi);
const result = await hooks['before_agent_start'](
  {systemPrompt: 'BASE', prompt: 'hi'},
  {model: {provider: 'ccproxy', id: 'deepseek/deepseek-v4.1-flash', input: ['text', 'image']}, ui: {notify() {}}, logger: {warn() {}}},
);
assert.match(result.systemPrompt, /ccproxy\/deepseek\/deepseek-v4\.1-flash/, 'the model name is still stated');
assert.match(result.systemPrompt, /唯一事实来源/, 'the identity rule is still stated');
assert.match(result.systemPrompt, /不要主动提及或暴露模型/, 'the model is not volunteered in other answers');
assert.ok(result.systemPrompt.startsWith('BASE'), 'the base prompt is preserved, not replaced');

console.log('test_model_capability: ok');
