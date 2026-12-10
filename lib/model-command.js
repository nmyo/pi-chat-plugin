'use strict';
// /model is a bridge command, not an extension command: Pi's own /model is an
// interactive-mode selector, so over RPC the same job is two commands,
// `get_available_models` and `set_model`. Everything here is what those two answers
// turn into -- the list, the pick and the refusal -- so the QQ and Weixin bridges
// cannot explain a switch differently.
//
// lib/model_command.py is the same module for the Telegram bridge; the wording lives
// in shared/replies.json so both languages send one sentence.
const {connect} = require('node:net');

// The launcher merges every configured endpoint and passes the result down; this
// module never re-derives endpoints from the registry. A provider with no recorded
// endpoint is trusted, not reported broken (GLOSSARY: 端点信任级别).
function endpoints() {
  try { return JSON.parse(process.env.PI_MODEL_ENDPOINTS || '{}'); } catch { return {}; }
}

// Credentials in the URL are stripped before anything is built, so a probe can never
// echo them into chat.
async function reachable(baseUrl) {
  let url;
  try { url = new URL(baseUrl); } catch { return false; }
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  return new Promise(resolve => {
    const socket = connect({host: url.hostname, port});
    const done = ok => { socket.destroy(); resolve(ok); };
    socket.setTimeout(5000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

// Only an endpoint that is configured gets probed; a missing one means nothing to
// check, so the switch is allowed.
async function unreachable(provider) {
  const baseUrl = endpoints()[provider];
  return baseUrl ? !(await reachable(baseUrl)) : false;
}

function label(model) {
  // A child with no model configured reports a placeholder instead of nothing, so
  // "unknown/unknown" never reaches chat as if it were a real model.
  if (!model || !model.id || model.id === 'unknown') return '未知';
  return `${model.provider}/${model.id}` + (model.name && model.name !== model.id ? `（${model.name}）` : '');
}

// A channel message has a length limit, so a long registry is cut rather than
// truncated mid-list.
function listing(models) {
  const lines = models.slice(0, 20).map((m, i) => `${i + 1}. ${label(m)}`);
  if (models.length > 20) lines.push(`…共 ${models.length} 个模型，仅列出前 20 个。`);
  return lines.join('\n');
}

// Model ids contain slashes (deepseek/deepseek-v4.1-flash), so the argument is
// matched against the list instead of being split into provider and id.
function pick(models, argument) {
  if (/^[1-9]\d{0,2}$/.test(argument)) return models[Number(argument) - 1];
  return models.find(m => argument === `${m.provider}/${m.id}` || argument === m.id);
}

// The copy is not reworded here: replies.json carries the sentences, this fills them.
function fill(template, values) {
  return Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);
}

// One answer per message: list when no argument, switch when there is one.
async function answer({replies, snapshot, argument, setModel}) {
  const {current, models} = snapshot;
  if (!models || !models.length) return replies.model_empty;
  if (!argument) return fill(replies.model_list, {current: label(current), list: listing(models)});
  const picked = pick(models, argument);
  if (!picked) return replies.model_unknown;
  // Switching only records the choice, so an unreachable endpoint would report
  // success and fail on the next task.
  if (await unreachable(picked.provider)) return fill(replies.model_unreachable, {model: label(picked)});
  const event = await setModel(picked.provider, picked.id);
  if (!event) return replies.backend_down;
  if (!event.success) return fill(replies.model_switch_failed, {error: event.error || replies.unknown_error});
  return fill(replies.model_switched, {model: label(picked)});
}

module.exports = {answer, fill, label, listing, pick, unreachable};
