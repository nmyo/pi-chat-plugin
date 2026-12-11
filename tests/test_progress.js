'use strict';
// The two progress sentences and their timing have one home for three platforms.
// Same table as tests/test_progress.py: the Python and JavaScript copies are held
// to one set of cases, because two copies of a schedule drift like two copies of a
// sentence.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {ProgressTurn, TIMING} = require('../shared/progress.js');

const CASES = JSON.parse(fs.readFileSync(path.join(__dirname, 'progress_cases.json'), 'utf8'));
const TEXTS = ['notice', 'remind'];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function runCase(testCase) {
  const sent = [];
  const progress = new ProgressTurn(text => sent.push(text), {texts: TEXTS, delays: testCase.delays});
  progress.start();
  if ('stopped_after' in testCase) {
    await wait(testCase.stopped_after);
    progress.stop();
  }
  if ('prompted_after' in testCase) {
    await wait(testCase.prompted_after);
    progress.markPrompted();
  }
  await wait(testCase.waited);
  progress.stop();
  return sent;
}

(async () => {
  for (const testCase of CASES) {
    assert.deepEqual(await runCase(testCase), testCase.expect, testCase.why);
  }
  // The harness has to be able to fail: a table where every case expects silence
  // would pass while the notice was never sent at all.
  assert.ok(CASES.some(c => c.expect.length), 'no case expects a notice; the table went quiet');
  assert.ok(CASES.some(c => !c.expect.length), 'no case expects silence; the stop paths are untested');

  // A failing sender must not escape as an unhandled rejection from a timer.
  const progress = new ProgressTurn(() => { throw new Error('sender down'); }, {texts: TEXTS, delays: [10, 20]});
  progress.start();
  await wait(60);
  progress.stop();

  // Timings come from the shared file, and a broken override falls back to it
  // instead of silencing the notice.
  assert.ok(TIMING.first_ms > 0 && TIMING.remind_ms > TIMING.first_ms, JSON.stringify(TIMING));
  process.env.PI_PROGRESS_MS = 'not-a-number';
  delete require.cache[require.resolve('../shared/progress.js')];
  const reloaded = require('../shared/progress.js');
  const timing = new reloaded.ProgressTurn(() => {}, {texts: TEXTS});
  assert.deepEqual(timing.delays, [TIMING.first_ms, TIMING.remind_ms],
    'a broken override falls back to the shared file: ' + JSON.stringify(timing.delays));
  delete process.env.PI_PROGRESS_MS;
  console.log('progress cases passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
