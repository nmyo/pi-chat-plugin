'use strict';
// One state per conversation, shared by the two JavaScript bridges.
//
// Both used to keep a single child process, a single busy flag and a single pending
// offer at module level, which was the same thing while exactly one account was
// answered. A second account made them shared: one person's turn refused another
// person's message, and one set of pending files let anybody claim somebody else's
// photo. The Telegram bridge solves the same problem in Python; this is the same
// shape so the two cannot drift apart on what "a chat" owns.

// A chat id has to name a directory under session_dir, so anything that is not a
// plain token is replaced by a digest instead of being sanitised: sanitising can map
// two ids onto one directory, and QQ openids are not the only shape these ids take.
function chatToken(id) {
  const value = String(id ?? '');
  return /^[A-Za-z0-9_-]{1,64}$/.test(value)
    ? value
    : require('node:crypto').createHash('sha256').update(value).digest('hex').slice(0, 16);
}

// QQ assigns a separate member_openid within each group. Never compare it
// with a private user_openid or trust a display name or a message field.
const qqId=id=>typeof id==='string' && /^[A-Za-z0-9_+=-]{1,128}$/.test(id);
function validGroupEvent(d) { return qqId(d.group_openid) && qqId(d.author?.member_openid); }
function validGroupModel(model) {
  return [model?.provider,model?.id].every(s=>typeof s==='string' && s.length>0 && !s.startsWith('-') && !/[\s\x00-\x1f]/.test(s));
}
function validGroups(bindings) {
  return Array.isArray(bindings) && bindings.every(b=>
    b?.member_openid===undefined && (b?.model===undefined || validGroupModel(b.model)) && [b?.appid,b?.owner,b?.group_openid].every(qqId)) &&
    new Set(bindings.map(b=>b.group_openid)).size===bindings.length;
}
function boundGroup(section, d, appId, owner) {
  const bindings=section.groups;
  return validGroupEvent(d) && validGroups(bindings) && bindings.some(b=>b.appid===appId && b.owner===owner &&
    b.group_openid===d.group_openid);
}

// One journal line per unknown account is what lets an operator fill in the
// whitelist, but a public bot can be written to by anybody: the remembered ids are
// capped like the message dedupe set, so a stranger cannot grow them without bound.
function unknownTracker({log, max = 1000}) {
  const seen = new Set();
  return id => {
    if (!id || seen.has(id)) return;
    if (seen.size >= max) seen.delete(seen.values().next().value);
    seen.add(id);
    log(id);
  };
}

class ChatStates {
  // `max` is a memory guard, not a queue: a chat above the cap is only dropped when
  // it is idle, never in the middle of a turn.
  constructor({max, create, dispose, active = state => state.busy}) {
    this.max = max;
    this.create = create;
    this.dispose = dispose;
    this.active = active;
    this.map = new Map();
  }
  get(id) {
    let state = this.map.get(id);
    if (state) this.map.delete(id);
    else state = this.create(id);
    this.map.set(id, state);
    state.lastUsed = Date.now();
    this.room(id);
    return state;
  }
  // Every live chat, for a shutdown that has to stop the children it started.
  all() { return [...this.map.values()]; }
  // Least recently used idle chat loses its child; running turns are left alone even
  // when that means going over the cap, because dropping one loses an answer someone
  // is waiting for.
  room(keep) {
    if (this.map.size <= this.max) return;
    for (const [id, state] of this.map) {
      if (this.map.size <= this.max) break;
      // `keep` is the chat that just asked: evicting it would kill the child that
      // was about to answer the message being handled right now.
      if (id === keep || this.active(state)) continue;
      this.map.delete(id);
      try { this.dispose(state); } catch { /* a dying child must not take the bridge down */ }
    }
  }
}

module.exports = {chatToken, validGroupModel, validGroupEvent, validGroups, boundGroup, unknownTracker, ChatStates};
