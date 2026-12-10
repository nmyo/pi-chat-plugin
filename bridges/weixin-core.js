'use strict';
function createHandler({owner, ask, send, status, newSession, model, builtin, decide = () => false}) {
  return async msg => {
    if (!owner || msg.from_user_id !== owner || msg.group_id || msg.message_type !== 1 || !msg.context_token) return;
    const items = msg.item_list || [];
    if (!items.length || items.some(item => item.type !== 1)) return;
    const text = items.map(item => item.text_item?.text || '').join('\n').trim();
    if (!text || decide(text)) return;
    // Pi's builtin commands (/session, /thinking, /name ...) are dispatched by the
    // terminal and by nothing over RPC: `builtin` answers those, and returns null for
    // text that is not one of them.
    const answered = builtin ? await builtin(text) : null;
    const answer = text === '/status' && status ? await status()
      : text === '/new' && newSession ? await newSession()
      // /model is answered here because Pi's own /model is an interactive selector:
      // the bridge asks the child for the list and the switch over RPC.
      : /^\/model(\s|$)/.test(text) && model ? await model(text.replace(/^\/model\s*/, '').trim())
      : answered !== null && answered !== undefined ? answered
      : await ask(text, msg);
    if (answer) await send(msg, answer);
  };
}
module.exports = {createHandler};
