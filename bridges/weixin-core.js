'use strict';
function createHandler({owner, ask, send, status, decide = () => false}) {
  return async msg => {
    if (!owner || msg.from_user_id !== owner || msg.group_id || msg.message_type !== 1 || !msg.context_token) return;
    const items = msg.item_list || [];
    if (!items.length || items.some(item => item.type !== 1)) return;
    const text = items.map(item => item.text_item?.text || '').join('\n').trim();
    if (!text || decide(text)) return;
    const answer = text === '/status' && status ? await status() : await ask(text, msg);
    if (answer) await send(msg, answer);
  };
}
module.exports = {createHandler};
