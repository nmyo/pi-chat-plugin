'use strict';
// A one-off `/schedule once` used to leave its unit behind forever: the timer
// stayed `active (elapsed)` and `/etc/systemd/system/pi-once-*.{service,timer}`
// accumulated one pair per reminder. Nothing failed, so it went unnoticed until
// `systemctl list-units` reported a growing pile of dead units.
//
// Two things have to be true, and the difference between them is what a naive fix
// gets wrong: the unit files must be removed, *and* the timer must be stopped.
// Deleting the files alone leaves a ghost (`not-found ... active`) behind, because
// systemd keeps the loaded unit until it is told to stop.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const SOURCE = readFileSync(join(ROOT, 'extensions/session-manager.ts'), 'utf8');

// The unit bodies are assembled as strings inside createSchedule; read that block
// rather than duplicating the wording here.
const start = SOURCE.indexOf('function createSchedule');
assert.ok(start > 0, 'createSchedule is present');
const body = SOURCE.slice(start, SOURCE.indexOf('\n}\n', start));

// The one-off branch is the cleanup under test.
const onceBranch = body.slice(body.indexOf('kind === "once"'), body.indexOf('const timer = kind === "once"'));

assert.match(body, /ExecStartPost=/, 'the one-off cleans up after itself');
assert.match(onceBranch, /disable --now --no-block/, 'stopping the timer must not block on this unit');
assert.match(onceBranch, /rm -f[^"]*\.service/, 'the service file is removed');
assert.match(onceBranch, /rm -f[^"]*\.timer/, 'the timer file is removed');
assert.match(onceBranch, /daemon-reload/, 'systemd is told the files are gone');

// The reminder rings in the chat that created it. The QQ sender reads Pi's chat from
// the environment (its notify path takes no argument), so without this line every
// guest's timer rang in the owner's chat.
assert.match(body, /Environment=PI_NOTIFY_CHAT=/, 'the QQ notification carries the chat that asked');
// notify.py takes the chat as an argument and only understands numeric ids; the
// other platforms' ids are not numbers, so a non-numeric chat must not be passed.
assert.match(body, /\/\^\\d\+\$\/\.test\(chatUser\)/, 'only a numeric chat id is passed to notify.py');

// A daily schedule must survive: it is meant to fire repeatedly.
assert.match(body, /OnCalendar=\*-\*-\* /, 'a daily timer uses a calendar expression');
assert.match(body, /Persistent=true/, 'a missed daily run is not skipped');

// The cleanup runs after a successful send, but must also run when the send fails:
// a reminder whose notification could not be delivered should not keep retrying
// forever either. The leading `-` is what makes systemd ignore its exit status.
const cleanup = body.match(/ExecStartPost=(-?)\/bin\/sh -c '([^']+)'/);
assert.ok(cleanup, 'the cleanup is a shell script');
assert.equal(cleanup[1], '-', 'a failing cleanup must not mark the send as failed');

// Run the cleanup for real against throwaway names: the shell is the part that
// has to actually delete files, and a typo in the path would only show up here.
const tmp = mkdtempSync(join(tmpdir(), 'sched-'));
const script = cleanup[2]
  // systemctl would touch the real manager; the assertions above cover it.
  .replace(/systemctl[^;]*;?/g, '');
writeFileSync(join(tmp, 'probe.service'), '');
writeFileSync(join(tmp, 'probe.timer'), '');
// The real unit name is a timestamp; substitute a probe name for both namings.
const runnable = script
  .replaceAll('${unitDir}', tmp)
  .replaceAll('${name}', 'probe');
assert.ok(runnable.includes('probe.service'), 'the script names the real files');
execFileSync('/bin/sh', ['-c', runnable]);
assert.equal(existsSync(join(tmp, 'probe.service')), false, 'the service file is gone after cleanup');
assert.equal(existsSync(join(tmp, 'probe.timer')), false, 'the timer file is gone after cleanup');
rmSync(tmp, {recursive: true, force: true});

console.log('test_schedule_cleanup: ok');
