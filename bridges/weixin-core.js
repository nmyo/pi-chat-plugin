'use strict';
// The slash commands this bridge answers are a short list: everything else is
// wanted by the terminal or by another platform. Handing an unhandled command to
// the model turned `/restart` into a task for an agent that holds the bash tool,
// and `/help` into a made-up list -- the other two bridges never do that. The
// wording is here, not in shared/replies.json, because no other platform can
// produce this situation (that file is for cross-platform sentences only).
const NOT_HERE = '微信不支持这个命令；可用命令有 /stop、/status、/new、/model、/thinking、/name。';
// A command is a slash followed by letters; "/etc/hosts" is a path.
const isCommand = text => /^\/[A-Za-z][A-Za-z0-9_-]*(\s|$)/.test(text);
// WeChat takes 3000 characters per message. Counting in code points keeps an emoji
// whole: split by UTF-16 units and each half becomes a replacement character on the
// other side, which is what a chunk boundary landing inside one used to do.
const MAX_CHARS = 3000;
const conversation = require('../shared/conversation');
const REPLIES = require('../shared/replies.json');
const mediaLib = require('./weixin-media');
function splitText(text) { return conversation.split(text, MAX_CHARS); }
// `users` is the whitelist the bridge read at start: the owner plus whoever the
// platform config names. Everything a conversation owns is reached through the
// message, because several accounts share one poll loop but not one child.
function createHandler({users = [], ask, send, status, newSession, model, builtin, stateOf, authorized = () => true, unknown = () => {}, trace = () => {}, media}) {
  const chats = new Map();
  const getChat = stateOf || (msg => {
    if (!chats.has(msg.from_user_id)) chats.set(msg.from_user_id, {});
    return chats.get(msg.from_user_id);
  });
  const ensurePending = chat => {
    if (!chat.pendingMedia) chat.pendingMedia = new Map();
    return chat.pendingMedia;
  };
  async function answerTurn(msg, chat, turn, text, images = []) {
    if (!authorized()) return trace(msg, 'skip=inactive');
    let answer;
    try { answer = await ask(text, msg, turn, images); }
    catch { answer = REPLIES.backend_down; }
    if (turn.cancelled) return trace(msg, 'skip=cancelled');
    if (!answer) return trace(msg, 'skip=no_answer');
    if (!authorized()) return trace(msg, 'skip=inactive');
    await send(msg, answer);
  }
  async function handleAttachment(msg, chat, att, caption, handling, turn) {
    if (!authorized()) return trace(msg, 'skip=inactive');
    if (!media?.receive || !media?.analyze) return trace(msg, 'skip=non_text');
    let received;
    try { received = await media.receive(att, msg); }
    catch { received = null; }
    if (turn.cancelled) return trace(msg, 'skip=cancelled');
    if (!received?.path) {
      return send(msg, received?.reason || REPLIES.upload_busy).catch(() => {});
    }
    let analyzed;
    try { analyzed = await media.analyze(att, received.path, msg); }
    catch { analyzed = {images: [], videoInfo: null}; }
    if (turn.cancelled) return trace(msg, 'skip=cancelled');
    if (analyzed?.tooLarge) {
      return send(msg, analyzed.reason || mediaLib.mediaTooLargeReason()).catch(() => {});
    }
    const prompt = mediaLib.mediaPrompt(att.kind, received.path, caption, handling, analyzed?.videoInfo);
    const images = Array.isArray(analyzed?.images) ? analyzed.images : [];
    return answerTurn(msg, chat, turn, prompt, images);
  }
  function submitAttachment(msg, chat, att, caption, handling) {
    return conversation.enqueue(chat, turn =>
      handleAttachment(msg, chat, att, caption, handling, turn),
    note => send(msg, note)).catch(() => {});
  }
  return async msg => {
    if (!msg) return;
    if (msg.group_id) return trace(msg,'skip=group');
    if (msg.message_type !== 1) return trace(msg,'skip=message_type');
    if (!msg.context_token) return trace(msg,'skip=no_context');
    if (!users.includes(msg.from_user_id)) {
      if (typeof msg.from_user_id==='string' && /^[a-zA-Z0-9_@.:-]{1,128}$/.test(msg.from_user_id)) unknown(msg.from_user_id);
      return trace(msg,'skip=unauthorized');
    }
    if (!authorized()) return trace(msg,'skip=inactive');
    const items = msg.item_list;
    if (!Array.isArray(items) || !items.length) return trace(msg,'skip=no_items');
    const mediaItems = items.filter(item => mediaLib.mediaKindOfType(item?.type));
    const text = items.filter(item => item?.type === 1).map(item => item.text_item?.text || '').join('\n').trim();
    if (!mediaItems.length && items.some(item => item?.type !== 1)) return trace(msg,'skip=non_text');
    if (!mediaItems.length && !text) return trace(msg,'skip=empty');
    if (mediaItems.length && (!media?.receive || !media?.analyze)) return trace(msg,'skip=non_text');
    trace(msg, mediaItems.length ? 'route=media'
      : text === '/status' ? 'route=status'
      : isCommand(text) ? 'route=command' : 'route=text');
    const chat = getChat(msg);
    if (!mediaItems.length && (text === '停止' || text === '取消' || text === '/stop')) {
      return send(msg, conversation.stop(chat, () => chat.pi?.cancel()));
    }
    if (!mediaItems.length && isCommand(text)) {
      // Pi's builtin commands (/session, /thinking, /name ...) are dispatched by the
      // terminal and by nothing over RPC: `builtin` answers those, and returns null for
      // text that is not one of them.
      const answered = builtin ? await builtin(text, msg) : null;
      const answer = text === '/status' && status ? await status()
        : text === '/new' && newSession ? await newSession(msg)
        // /model is answered here because Pi's own /model is an interactive selector:
        // the bridge asks the child for the list and the switch goes over RPC.
        : /^\/model(\s|$)/.test(text) && model ? await model(text.replace(/^\/model\s*/, '').trim(), msg)
        : answered !== null && answered !== undefined ? answered
        // Anything left that looks like a command is not one this bridge has: it is
        // answered here so it never reaches the model as a task.
        : NOT_HERE;
      if (answer) await send(msg, answer);
      else trace(msg,'skip=no_answer');
      return;
    }
    if (mediaItems.length) {
      // A caption travels with the attachment it was sent with. Files over the
      // confirmation threshold wait in pendingMedia until the user says y/n.
      const work = [];
      for (const item of mediaItems) {
        const att = mediaLib.attachmentOfItem(item);
        if (!att) continue;
        if (mediaLib.needsConfirmation(att.size)) {
          ensurePending(chat);
          mediaLib.rememberMedia(chat, att, msg, text);
          await send(msg, mediaLib.confirmPrompt(att.kind, att.size, text)).catch(() => {});
        } else {
          work.push(submitAttachment(msg, chat, att, text, ''));
        }
      }
      await Promise.all(work);
      return;
    }
    const pendingCodes = ensurePending(chat);
    if (pendingCodes.size) {
      const confirmation = mediaLib.parseConfirmation(text);
      if (mediaLib.isDecline(text)) {
        for (const code of mediaLib.liveMediaCodes(chat)) mediaLib.takeMedia(chat, code);
        return send(msg, REPLIES.declined);
      }
      if (confirmation) {
        const code = mediaLib.liveMediaCode(chat, confirmation.code);
        if (code === mediaLib.AMBIGUOUS) {
          const labels = mediaLib.liveMediaLabels(chat);
          return send(msg, mediaLib.ambiguousPrompt(labels));
        }
        if (chat.busy) return send(msg, REPLIES.busy);
        const entry = code ? mediaLib.takeMedia(chat, code) : null;
        if (!entry) return send(msg, confirmation.code === null ? REPLIES.no_pending_media : REPLIES.stale_media);
        return conversation.enqueue(chat, turn =>
          // Use the confirmation message's context_token, not the old media
          // message's: WeChat correlates replies with the latest inbound turn.
          handleAttachment(msg, chat, entry.att, entry.caption, confirmation.handling, turn),
        note => send(msg, note)).catch(() => {});
      }
    } else if (mediaLib.parseConfirmation(text) || mediaLib.isDecline(text)) {
      return send(msg, REPLIES.no_pending_media);
    }
    return conversation.enqueue(chat, turn => answerTurn(msg, chat, turn, text), note => send(msg, note));
  };
}
module.exports = {createHandler, splitText};
