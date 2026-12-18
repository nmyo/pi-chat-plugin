'use strict';
const replies = require('./replies.json');

// Only ordinary turns enter this queue. A maintenance lock or a raw RPC command
// must never be mistaken for a turn that can be interrupted or drained.
async function enqueue(chat, run, notify) {
  if (chat.turn) {
    if (chat.waiting.length >= 5) return notify(replies.queue_full);
    chat.waiting.push(run);
    return notify(replies.queued);
  }
  if (chat.busy) return notify(replies.busy);
  chat.busy = true;
  chat.waiting = [];
  try {
    while (run) {
      const turn = chat.turn = {cancelled:false};
      try { await run(turn); }
      catch { console.error('Conversation turn or delivery failed'); }
      run = chat.waiting.shift();
    }
  } finally {
    chat.turn = null;
    chat.busy = false;
  }
}

function stop(chat, interrupt) {
  if (!chat.turn) return replies.nothing_running;
  chat.waiting.length = 0;
  chat.turn.cancelled = true;
  interrupt();
  return replies.stopped;
}

function split(text, limit, budget = Infinity) {
  const chars = Array.from(text || '');
  const chunks = [];
  for (let start = 0; start < chars.length;) {
    let end = Math.min(start + limit, chars.length);
    // Don't lose a fitting QQ answer to an extra chunk after a soft break.
    const min = Math.max(start + Math.floor(limit / 2), chars.length - (budget - chunks.length - 1) * limit);
    if (end < chars.length) {
      outer: for (const marks of ['\n', '。！？!?', ' ']) {
        for (let i = end - 1; i >= min; i--) {
          if (marks.includes(chars[i])) { end = i + 1; break outer; }
        }
      }
    }
    chunks.push(chars.slice(start, end).join(''));
    start = end;
  }
  return chunks.length ? chunks : [''];
}

function progress(text, pending) {
  return text === replies.progress_remind && pending?.steps
    ? replies.progress_steps.replace('{count}', pending.steps) : text;
}
module.exports = {enqueue, stop, split, progress};
