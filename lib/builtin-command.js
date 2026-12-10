'use strict';
// Pi's builtin slash commands, answered from chat.
//
// The terminal dispatches /thinking, /name and the rest itself; over RPC nothing
// does. So each name in shared/builtin-commands.json either maps to the RPC call that
// does the same job, or is declared terminal-only and answered with a sentence. Both
// outcomes are better than the old behaviour, where "/thinking" was not in the catalog
// and came back as "没有这个命令".
//
// Only /thinking and /name are routed. /session, /clone, /export and /compact are
// terminal-only on purpose: they answer questions nobody asked from a chat window, and
// keeping the chat surface to the commands with a real use here is worth more than
// wiring everything that RPC happens to support.
//
// lib/builtin_command.py is the same module for the Telegram bridge; the wording
// lives in shared/replies.json so both languages send one sentence.
const {fill} = require('./model-command');
const TABLE = require('../shared/builtin-commands.json').commands;

// Only a bare command word counts: "/modelling" is a word, and "/var/log" is a path
// the user pasted, not a command.
function parse(text) {
  const found = /^\/([a-z][a-z-]*)(?:\s+([\s\S]*))?$/.exec(String(text).trim());
  return found ? {name: found[1], argument: (found[2] || '').trim()} : null;
}

// The command and what to do about it, or null when the text is not a Pi builtin.
// The catalog's own commands are answered before this, so /model, /new and /reload
// arrive here only by mistake.
function route(text) {
  const parsed = parse(text);
  if (!parsed) return null;
  const entry = TABLE.find(command => command.name === parsed.name);
  return entry ? {name: parsed.name, argument: parsed.argument, action: entry.route} : null;
}

// The routed commands, for /help: the ones chat can actually run.
function helpLines() {
  return TABLE.filter(command => command.help).map(command => `/${command.name} ${command.help}`);
}

function failed(replies, command, event) {
  if (!event) return replies.backend_down;
  return fill(replies.builtin_failed, {command, error: event.error || replies.unknown_error});
}

// One answer per message, from one RPC call or a short exchange; `call` is the
// bridge's non-turn command channel, the same one /new and /model use. Every route
// here is a state read or a short write: none of them runs a model turn, which is why
// compaction is left to the terminal.
async function answer({replies, route: r, call}) {
  const command = '/' + r.name;
  if (!r.action) return fill(replies.builtin_terminal_only, {command});
  if (r.action === 'thinking') {
    const listed = await call({type: 'get_available_thinking_levels'});
    if (!listed || !listed.success) return failed(replies, command, listed);
    const levels = (listed.data || {}).levels || [];
    if (r.argument) {
      // The child clamps an unknown level instead of refusing it, so the check has
      // to happen here or "/thinking foo" would silently become some other level.
      if (!levels.includes(r.argument)) return fill(replies.builtin_thinking_unknown, {level: r.argument, levels: levels.join('、')});
      const event = await call({type: 'set_thinking_level', level: r.argument});
      return event && event.success ? fill(replies.builtin_thinking_set, {level: r.argument}) : failed(replies, command, event);
    }
    const state = await call({type: 'get_state'});
    if (!state || !state.success) return failed(replies, command, state);
    return fill(replies.builtin_thinking_current, {level: state.data.thinkingLevel || replies.unknown_error, levels: levels.join('、')});
  }
  if (r.action === 'name') {
    if (r.argument) {
      const event = await call({type: 'set_session_name', name: r.argument});
      return event && event.success ? fill(replies.builtin_name_set, {name: r.argument}) : failed(replies, command, event);
    }
    const state = await call({type: 'get_state'});
    if (!state || !state.success) return failed(replies, command, state);
    return fill(replies.builtin_name_current, {name: state.data.sessionName || '未命名'});
  }
  // new/model/reload are the bridge's own commands and never reach this module.
  // Answering as terminal-only is wrong but visible; saying nothing would look like
  // a successful command.
  return fill(replies.builtin_terminal_only, {command});
}

module.exports = {answer, helpLines, parse, route};
