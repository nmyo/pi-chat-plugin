'use strict';
// A long turn has to say it is still running.
//
// QQ has no typing indicator at all, and neither Telegram's nor WeChat's survives
// being ignored: a client that hides it, or a user who looks up after five minutes,
// sees the same silence as a dead bridge. So all three platforms send the same two
// sentences at the same two offsets, and those live in shared/replies.json and
// shared/progress.json. The Python twin is shared/progress.py; both are tested
// against the same table in tests/progress_cases.json, because two copies of a
// schedule drift exactly like two copies of a sentence.
const fs = require('node:fs');
const path = require('node:path');
const TIMING = JSON.parse(fs.readFileSync(path.join(__dirname, 'progress.json'), 'utf8'));
const REPLIES = JSON.parse(fs.readFileSync(path.join(__dirname, 'replies.json'), 'utf8'));

// An empty or broken override falls back to the shared file instead of silencing
// the notice: a typo in a unit file must not bring back the silence this exists for.
const milliseconds = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};
const offset = (envKey, jsonKey) => milliseconds(process.env[envKey], TIMING[jsonKey]);

class ProgressTurn {
  constructor(notify, options = {}) {
    this.notify = notify;
    this.texts = options.texts || [REPLIES.progress_notice, REPLIES.progress_remind];
    this.delays = options.delays
      || [offset('PI_PROGRESS_MS', 'first_ms'), offset('PI_PROGRESS_REMIND_MS', 'remind_ms')];
    this.timers = [];
    this.asked = false;
  }
  start() {
    this.delays.forEach((delay, index) => {
      const timer = setTimeout(() => {
        // A prompt already asks the user something: a "still running" line next to
        // it would talk over the question they have to answer.
        if (this.asked || !this.texts[index]) return;
        Promise.resolve().then(() => this.notify(this.texts[index])).catch(() => {});
      }, delay);
      if (typeof timer.unref === 'function') timer.unref();
      this.timers.push(timer);
    });
    return this;
  }
  markPrompted() {
    this.asked = true;
    this.cancel();
  }
  stop() { this.cancel(); }
  cancel() { for (const timer of this.timers.splice(0)) clearTimeout(timer); }
}

module.exports = {ProgressTurn, TIMING};
