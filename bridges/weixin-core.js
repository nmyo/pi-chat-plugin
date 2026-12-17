'use strict';
// The slash commands this bridge answers are a short list: everything else is
// wanted by the terminal or by another platform. Handing an unhandled command to
// the model turned `/restart` into a task for an agent that holds the bash tool,
// and `/help` into a made-up list -- the other two bridges never do that. The
// wording is here, not in shared/replies.json, because no other platform can
// produce this situation (that file is for cross-platform sentences only).
const REPLIES = require('../shared/replies.json');
const approve = ['同意','y'], deny = ['否定','n'];
const decisionHint = '回复“'+approve.join('”或“')+'”批准，回复“'+deny.join('”或“')+'”拒绝。';
function decision(text) {
  const value=text.trim().toLowerCase();
  if (approve.includes(value)) return true;
  if (deny.includes(value)) return false;
}
const NOT_HERE = '微信不支持这个命令；可用命令有 /status、/new、/model、/thinking、/name、/review。';
// A command is a slash followed by letters; "/etc/hosts" is a path.
const isCommand = text => /^\/[A-Za-z][A-Za-z0-9_-]*(\s|$)/.test(text);
// WeChat only shows "typing" while the client is in the conversation, so a turn that
// runs for minutes still looks dead. The same two sentences every other platform
// sends are started here, where the waiting message is known; `prompted` says an
// approval prompt already asked the user something. Both live in shared/.
const {ProgressTurn} = require('../shared/progress.js');
// WeChat takes 3000 characters per message. Counting in code points keeps an emoji
// whole: split by UTF-16 units and each half becomes a replacement character on the
// other side, which is what a chunk boundary landing inside one used to do.
const MAX_CHARS = 3000;
function splitText(text) {
  const chars = Array.from(text || '');
  const chunks = [];
  for (let i = 0; i < chars.length; i += MAX_CHARS) chunks.push(chars.slice(i, i + MAX_CHARS).join(''));
  return chunks.length ? chunks : [''];
}
// `users` is the whitelist the bridge read at start: the owner plus whoever the
// platform config names. Everything a conversation owns is reached through the
// message, because several accounts share one poll loop but not one child.
function createHandler({users = [], ask, send, status, newSession, model, builtin, decide = () => false, prompted = () => false, unknown = () => {}}) {
  const askWithProgress = async (run, msg) => {
    const progress = new ProgressTurn(text => (prompted(msg) ? undefined : send(msg, text))).start();
    try { return await run(); } finally { progress.stop(); }
  };
  return async msg => {
    if (!msg || msg.group_id || msg.message_type !== 1 || !msg.context_token) return;
    // An unlisted account is dropped without a reply; the bridge logs its id once so
    // the whitelist can be filled in.
    if (!users.includes(msg.from_user_id)) {
      if (typeof msg.from_user_id==='string' && /^[a-zA-Z0-9_@.:-]{1,128}$/.test(msg.from_user_id)) unknown(msg.from_user_id);
      return;
    }
    const items = msg.item_list || [];
    if (!items.length || items.some(item => item.type !== 1)) return;
    const text = items.map(item => item.text_item?.text || '').join('\n').trim();
    if (!text || decide(text, msg)) return;
    if (decision(text)!==undefined) return send(msg, REPLIES.approval_none);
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
      : isCommand(text) && !/^\/review(?:\s|$)/.test(text) ? NOT_HERE
      : await askWithProgress(() => ask(text, msg), msg);
    if (answer) await send(msg, answer);
  };
}
module.exports = {createHandler, splitText, decision, decisionHint};
