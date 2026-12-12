'use strict';
// How long a platform's Pi child may sit with nothing to answer, in milliseconds.
//
// The value lives in shared/child-lifecycle.json; this module is the one place that
// turns it (plus the PI_CHILD_IDLE_MS override) into a number, so the two JavaScript
// bridges cannot drift. The Python twin is shared/child_lifecycle.py, and both are
// checked against the same table in tests/child_idle_cases.json.
const fs = require('node:fs');
const path = require('node:path');
const TIMING = JSON.parse(fs.readFileSync(path.join(__dirname, 'child-lifecycle.json'), 'utf8'));

// A broken override must not mean "stop the child at once": only a positive number
// is taken, anything else falls back to the shared value.
const idleMs = () => {
  const parsed = Number(process.env.PI_CHILD_IDLE_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : TIMING.idle_ms;
};

module.exports = {idleMs};
