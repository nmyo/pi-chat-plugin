'use strict';
// Same table as tests/test_child_idle.py: a JavaScript and a Python copy of one
// threshold drift exactly like two copies of one number, so both are held to the
// shared cases instead of each carrying its own expectations.
const assert = require('node:assert');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const CASES = JSON.parse(fs.readFileSync(path.join(__dirname, 'child_idle_cases.json'), 'utf8'));
const SHARED = JSON.parse(fs.readFileSync(path.join(ROOT, 'shared', 'child-lifecycle.json'), 'utf8'));
const {idleMs} = require(path.join(ROOT, 'shared', 'child-lifecycle'));

test('空闲阈值：两种语言对同一张表给出同一个答案', () => {
  const before = process.env.PI_CHILD_IDLE_MS;
  try {
    for (const item of CASES) {
      if (item.env === null) delete process.env.PI_CHILD_IDLE_MS;
      else process.env.PI_CHILD_IDLE_MS = String(item.env);
      const expected = item.expect_ms === 'shared' ? SHARED.idle_ms : item.expect_ms;
      assert.strictEqual(idleMs(), expected, item.why);
    }
  } finally {
    if (before === undefined) delete process.env.PI_CHILD_IDLE_MS;
    else process.env.PI_CHILD_IDLE_MS = before;
  }
});

test('共享值本身是 30 分钟', () => {
  assert.strictEqual(SHARED.idle_ms, 30 * 60 * 1000);
});
