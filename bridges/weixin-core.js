'use strict';
// The slash commands this bridge answers are a short list: everything else is
// wanted by the terminal or by another platform. Handing an unhandled command to
// the model turned `/restart` into a task for an agent that holds the bash tool,
// and `/help` into a made-up list -- the other two bridges never do that. The
// wording is here, not in shared/replies.json, because no other platform can
// produce this situation (that file is for cross-platform sentences only).
const NOT_HERE = '微信不支持这个命令；可用命令有 /status、/new、/model、/thinking、/name。';
// A command is a slash followed by letters; "/etc/hosts" is a path.
const isCommand = text => /^\/[A-Za-z][A-Za-z0-9_-]*(\s|$)/.test(text);
// WeChat only shows "typing" while the client is in the conversation, so a turn that
// runs for minutes still looks dead. The same two sentences every other platform
// sends are started here, where the waiting message is known.
const {ProgressTurn} = require('../shared/progress.js');
// WeChat takes 3000 characters per message. Counting in code points keeps an emoji
// whole: split by UTF-16 units and each half becomes a replacement character on the
// other side, which is what a chunk boundary landing inside one used to do.
const MAX_CHARS = 3000;
const conversation = require('../shared/conversation');
function splitText(text) { return conversation.split(text, MAX_CHARS); }
// `users` is the whitelist the bridge read at start: the owner plus whoever the
// platform config names. Everything a conversation owns is reached through the
// message, because several accounts share one poll loop but not one child.
function createHandler({users = [], ask, send, status, newSession, model, builtin, stateOf, authorized = () => true, unknown = () => {}, trace = () => {}}) {
  const chats = new Map();
  const getChat = stateOf || (msg => {
    if (!chats.has(msg.from_user_id)) chats.set(msg.from_user_id, {});
    return chats.get(msg.from_user_id);
  });
  return async msg => {
    if (!msg) return;
    if (msg.group_id) return trace(msg,'skip=group');
    if (msg.message_type !== 1) return trace(msg,'skip=message_type');
    if (!msg.context_token) return trace(msg,'skip=no_context');
    if (!users.includes(msg.from_user_id)) {
      if (typeof msg.from_user_id==='string' && /^[a-zA-Z0-9_@.:-]{1,128}$/.test(msg.from_user_id)) unknown(msg.from_user_id);
      return trace(msg,'skip=unauthorized');
    }
    const items = msg.item_list;
    if (!Array.isArray(items) || !items.length) return trace(msg,'skip=no_items');
    if (items.some(item => item?.type !== 1)) return trace(msg,'skip=non_text');
    const text = items.map(item => item.text_item?.text || '').join('\n').trim();
    if (!text) return trace(msg,'skip=empty');
    trace(msg,text === '/status' ? 'route=status' : isCommand(text) ? 'route=command' : 'route=text');
    const chat = getChat(msg);
    if (text === '停止' || text === '取消') {
      return send(msg, conversation.stop(chat, () => chat.pi?.cancel()));
    }
    if (!isCommand(text)) {
      return conversation.enqueue(chat, async turn => {
        if (!authorized()) return trace(msg,'skip=inactive');
        const progress = new ProgressTurn(note => {
          if (!turn.cancelled && authorized()) return send(msg, conversation.progress(note, chat.pi?.pending));
        }).start();
        let answer;
        try { answer = await ask(text, msg, turn); }
        catch { answer = require('../shared/replies.json').backend_down; }
        finally { progress.stop(); }
        if (turn.cancelled) return trace(msg,'skip=cancelled');
        if (!answer) return trace(msg,'skip=no_answer');
        if (!authorized()) return trace(msg,'skip=inactive');
        await send(msg, answer);
      }, note => send(msg, note));
    }
    // Pi's builtin commands (/session, /thinking, /name ...) are dispatched by the
    // terminal and by nothing over RPC: `builtin` answers those, and returns null for
    // text that is not one of them.
    const answered = builtin ? await builtin(text, msg) : null;
    const answer = text === '/status' && status ? await status()
      : text === '/new' && newSession ? await newSession(msg)
      // /model is answered here because Pi's own /model is an interactive selector:
      // the bridge asks the child for the list and the switch over RPC.
      : /^\/model(\s|$)/.test(text) && model ? await model(text.replace(/^\/model\s*/, '').trim(), msg)
      : answered !== null && answered !== undefined ? answered
      // Anything left that looks like a command is not one this bridge has: it is
      // answered here so it never reaches the model as a task.
      : NOT_HERE;
    if (answer) await send(msg, answer);
    else trace(msg,'skip=no_answer');
  };
}
module.exports = {createHandler, splitText};
