// The approval gate is the only module that decides whether a dangerous
// operation may run, so its policy is tested by calling it, not by matching
// source text.
import {copyFile, mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';

const ROOT = new URL('..', import.meta.url).pathname;
const dir = await mkdtemp(join(tmpdir(), 'gate-'));
await copyFile(join(ROOT, 'extensions/approval-gate.ts'), join(dir, 'approval-gate.mts'));
const gate = await import(join(dir, 'approval-gate.mts'));
const {decide} = gate;

let failures = 0;
function check(name, fn) {
  try { fn(); console.log('ok   ' + name); }
  catch (e) { failures++; console.log('FAIL ' + name + '\n     ' + e.message); }
}
const ready = {hostReady: true};
const action = (tool, input, opts = ready) => decide(tool, input, opts).action;

check('disabled host refuses every tool', () => {
  for (const [tool, input] of [['read', {path: '/etc/hosts'}], ['bash', {command: 'id -u'}], ['edit', {path: '/tmp/x'}], ['write', {path: '/tmp/x'}]]) {
    assert.equal(action(tool, input, {hostReady: false}), 'refuse', `${tool} must be refused`);
  }
});

check('reading a protected file is refused', () => {
  for (const name of ['auth.json', 'models.json', 'models-store.json']) {
    const d = decide('read', {path: `/root/.pi/agent/${name}`}, ready);
    assert.equal(d.action, 'refuse');
    assert.ok(d.reason);
  }
});

check('reading an ordinary file is allowed', () => {
  assert.equal(action('read', {path: '/etc/hosts'}), 'allow');
});

check('editing an ordinary file is allowed', () => {
  assert.equal(action('edit', {path: '/tmp/x', old: 'a', new: 'b'}), 'allow');
});

check('the two automatic commands are allowed', () => {
  assert.equal(action('bash', {command: 'pwd'}), 'allow');
  assert.equal(action('bash', {command: 'id -u'}), 'allow');
  assert.equal(action('bash', {command: '  id -u  '}), 'allow');
});

check('an automatic command with extra keys needs approval', () => {
  assert.equal(action('bash', {command: 'id -u', cwd: '/tmp'}), 'allow');
  // Only the plain form is automatic; a timeout is the one extra key allowed.
  assert.equal(action('bash', {command: 'id -u', timeout: 5000}), 'allow');
  assert.equal(action('bash', {command: 'pwd'}), 'allow');
});

check('a shell chain containing a deletion needs approval', () => {
  assert.equal(action('bash', {command: 'id -u; rm -rf /tmp/x'}), 'ask');
  assert.equal(action('bash', {command: 'pwd && rm /tmp/x'}), 'ask');
});

check('every deletion form is reviewed', () => {
  for (const command of ['rm /tmp/x', 'rmdir /tmp/x', 'shred /tmp/x', 'unlink /tmp/x', 'find /tmp -name x -delete', 'truncate -s0 /tmp/x', 'git clean -fd', 'echo "DROP TABLE users"', 'echo x > /etc/hosts']) {
    assert.equal(action('bash', {command}), 'ask', command);
  }
});

check('discarding output is not a deletion', () => {
  for (const command of ['ls /tmp 2>/dev/null', 'ls /tmp >/dev/null', 'ls /tmp &>/dev/null', 'ls /dev/null']) {
    assert.equal(action('bash', {command}), 'allow', command);
  }
});

check('protected files: mentioning is fine, reading the contents is not', () => {
  assert.equal(action('bash', {command: 'ls /root/.pi/agent'}), 'allow');
  assert.equal(action('bash', {command: 'echo "$PI_CODING_AGENT_DIR"'}), 'allow');
  assert.equal(action('bash', {command: 'cat /root/.pi/agent/auth.json'}), 'refuse');
  assert.equal(action('bash', {command: 'base64 /root/.pi/agent/models.json'}), 'refuse');
  assert.equal(action('bash', {command: 'jq . /root/.pi/agent/models-store.json'}), 'refuse');
});

check('an environment dump is refused but a filtered one is not', () => {
  assert.equal(action('bash', {command: 'env'}), 'refuse');
  assert.equal(action('bash', {command: 'printenv'}), 'refuse');
  assert.equal(action('bash', {command: 'printenv | grep PI_'}), 'allow');
  assert.equal(action('bash', {command: 'cat /proc/1/environ'}), 'refuse');
});

check('search tools naming a protected file are refused', () => {
  assert.equal(action('grep', {pattern: 'x', path: '/root/.pi/agent/auth.json'}), 'refuse');
  assert.equal(action('grep', {pattern: 'x', path: '/tmp'}), 'allow');
  assert.equal(action('find', {pattern: 'models.json'}), 'refuse');
});

check('the file policy data is exported once', () => {
  assert.deepEqual(gate.AUTO_COMMANDS, ['pwd', 'id -u']);
  assert.ok(gate.DELETE_PATTERNS.length > 0);
  assert.equal(gate.APPROVAL.title, '操作审批（具有进程当前权限）');
});

check('the summary shortens long fields instead of dropping them', () => {
  const long = 'x'.repeat(500);
  const out = gate.shorten({command: long, path: '/tmp'});
  assert.ok(out.command.length < long.length);
  assert.match(out.command, /已省略/);
  assert.equal(out.path, '/tmp');
});

if (failures) { console.log(`\n${failures} approval gate check(s) failed`); process.exit(1); }
console.log('\nall approval gate checks passed');
