'use strict';
// The two JavaScript bridges share this file for what "a chat" owns. A mistake here
// is not a cosmetic one: two ids mapped onto one directory means one account reads
// another account's conversation, and a shared busy flag refuses the wrong person.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {chatToken, allowedUsers, unknownTracker, ChatStates} = require('../lib/chat-state.js');

test('a plain id names its own directory', () => {
  assert.equal(chatToken('807354927'), '807354927');
  assert.equal(chatToken('Ab-9_x'), 'Ab-9_x', 'QQ openids and WeChat ids are not numbers');
});

test('an id that cannot be a path component becomes a digest instead of being flattened', () => {
  // Sanitising is the tempting fix and the wrong one: 'a/b' and 'a?b' would both
  // become 'ab' and share a session. Different ids must stay different.
  const ids = ['a/b', 'a?b', '../etc', '', 'x'.repeat(65), 'a b'];
  const tokens = ids.map(chatToken);
  assert.equal(new Set(tokens).size, ids.length, 'no two ids collide: ' + JSON.stringify(tokens));
  for (const token of tokens) assert.match(token, /^[A-Za-z0-9_-]{1,64}$/, 'every token is a safe path component: ' + token);
  assert.equal(chatToken('a/b'), chatToken('a/b'), 'the same id always maps to the same directory');
});

test('the owner is allowed without being listed, so a single-account config is unchanged', () => {
  assert.deepEqual(allowedUsers({}, 'owner', 'qq'), ['owner']);
  assert.deepEqual(allowedUsers({user_ids: []}, 'owner', 'qq'), ['owner']);
  assert.deepEqual(allowedUsers({user_ids: ['guest']}, 'owner', 'qq'), ['owner', 'guest']);
  assert.deepEqual(allowedUsers({user_ids: ['owner', 'guest']}, 'owner', 'qq'), ['owner', 'guest'], 'a listed owner is not duplicated');
});

test('a malformed whitelist stops the bridge with a readable line', () => {
  // Silently ignoring the list would leave the bridge answering the owner only,
  // which looks exactly like a user who was never added.
  for (const bad of ['guest', 42, null, ['ok', 42], ['a b'], ['   '], [''], ['x'.repeat(129)]]) {
    assert.throws(() => allowedUsers({user_ids: bad}, 'owner', 'qq'), /user_ids/, 'rejects ' + JSON.stringify(bad));
  }
  assert.throws(() => allowedUsers({user_ids: ['a b']}, 'owner', 'weixin'), /weixin\.user_ids/,
    'the message names the platform section the operator has to edit');
  assert.throws(() => allowedUsers({user_ids: [42]}, 'owner', 'qq'), /docs\/deployment\.md/,
    'the message says where the field is documented');
});

test('an idle chat is evicted, a chat in the middle of a turn is not', () => {
  const disposed = [];
  const states = new ChatStates({
    max: 2,
    create: id => ({id, busy: false}),
    dispose: state => disposed.push(state.id),
  });
  const first = states.get('a');
  states.get('b');
  states.get('a'); // refreshed: 'b' is now the oldest
  states.get('c');
  assert.deepEqual(disposed, ['b'], 'the least recently used idle chat goes first');
  assert.equal(states.all().length, 2);
  // Never a running turn: the child holds the answer somebody is waiting for.
  states.get('a').busy = true;
  states.get('c').busy = true;
  states.get('d');
  assert.deepEqual(disposed, ['b'], 'a busy chat is kept even above the cap');
  assert.deepEqual(states.all().map(s => s.id).sort(), ['a', 'c', 'd']);
  // get() refreshes the order, so the same chat stays the same object.
  assert.equal(states.get('a'), first);
});

test('a chat with a request in flight counts as active', () => {
  const disposed = [];
  const states = new ChatStates({
    max: 1,
    create: id => ({id, busy: false, child: {pending: id === 'busy'}}),
    dispose: state => disposed.push(state.id),
    active: state => state.busy || Boolean(state.child.pending),
  });
  states.get('busy');
  states.get('idle');
  assert.deepEqual(disposed, [], 'a command waiting for its answer is not evicted');
  states.get('other');
  assert.deepEqual(disposed, ['idle'], 'the oldest idle chat goes, the waiting one stays');
});

test('a dying child does not take the bridge down', () => {
  const states = new ChatStates({max: 1, create: id => ({id, busy: false}), dispose: () => { throw new Error('kill failed'); }});
  states.get('a');
  assert.doesNotThrow(() => states.get('b'), 'a failing dispose is swallowed');
  assert.equal(states.all().length, 1);
});

test('an unknown account is reported once, and a flood of them cannot grow the set', () => {
  // The id is the only thing the operator needs to fill in the whitelist, so one
  // journal line per stranger is worth it; keeping every stranger forever is not.
  const logged = [];
  const note = unknownTracker({log: id => logged.push(id), max: 2});
  note('a');
  note('a');
  assert.deepEqual(logged, ['a'], 'the same stranger is named once, not once per message');
  note(null); note(undefined); note('');
  assert.deepEqual(logged, ['a'], 'a message without a sender id names nobody');
  note('b');      // the set is now full
  note('c');      // the oldest entry is forgotten to make room
  note('a');      // so it is named again, while 'b' and 'c' stay quiet
  assert.deepEqual(logged, ['a', 'b', 'c', 'a']);
});
