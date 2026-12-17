// The approval gate is the only module that decides whether a dangerous
// operation may run, so its policy is tested by calling it, not by matching
// source text.
import {symlink, copyFile, mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const ROOT = new URL('..', import.meta.url).pathname;
const dir = await mkdtemp(join(tmpdir(), 'gate-'));
await copyFile(join(ROOT, 'extensions/approval-gate.ts'), join(dir, 'approval-gate.mts'));
const gate = await import(join(dir, 'approval-gate.mts'));
const {decide} = gate;

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failures++; console.log('FAIL ' + name + '\n     ' + e.message); }
}
const ready = {hostReady: true};
const action = (tool, input, opts = ready) => decide(tool, input, opts).action;

await check('disabled host refuses every tool', () => {
  for (const [tool, input] of [['read', {path: '/etc/hosts'}], ['bash', {command: 'id -u'}], ['edit', {path: '/tmp/x'}], ['write', {path: '/tmp/x'}]]) {
    assert.equal(action(tool, input, {hostReady: false}), 'refuse', `${tool} must be refused`);
  }
});

await check('reading a protected file is refused', () => {
  for (const name of ['auth.json', 'models.json', 'models-store.json']) {
    const d = decide('read', {path: `/root/.pi/agent/${name}`}, ready);
    assert.equal(d.action, 'refuse');
    assert.ok(d.reason);
  }
});

await check('platform credentials cannot be read or modified by tools', () => {
  const path = '/root/.pi/agent/chat-bridge/credentials/qq-secret';
  for (const tool of ['read','write','edit']) assert.equal(action(tool,{path}),'refuse');
  assert.equal(action('bash',{command:`cat ${path}`}),'refuse');
});

await check('reading an ordinary file is allowed', () => {
  assert.equal(action('read', {path: '/etc/hosts'}), 'allow');
});

await check('editing an ordinary file is allowed', () => {
  assert.equal(action('edit', {path: '/tmp/x', old: 'a', new: 'b'}), 'allow');
});

await check('the two automatic commands are allowed', () => {
  assert.equal(action('bash', {command: 'pwd'}), 'allow');
  assert.equal(action('bash', {command: 'id -u'}), 'allow');
  assert.equal(action('bash', {command: '  id -u  '}), 'allow');
});

await check('an automatic command with extra keys needs approval', () => {
  assert.equal(action('bash', {command: 'id -u', cwd: '/tmp'}), 'ask');
  // Only the plain form is automatic; a timeout is the one extra key allowed.
  assert.equal(action('bash', {command: 'id -u', timeout: 5000}), 'allow');
  assert.equal(action('bash', {command: 'pwd'}), 'allow');
});

await check('a shell chain containing a deletion needs approval', () => {
  assert.equal(action('bash', {command: 'id -u; rm -rf /tmp/x'}), 'ask');
  assert.equal(action('bash', {command: 'pwd && rm /tmp/x'}), 'ask');
});

await check('every deletion form is reviewed', () => {
  for (const command of ['rm /tmp/x', 'rmdir /tmp/x', 'shred /tmp/x', 'unlink /tmp/x', 'find /tmp -name x -delete', 'truncate -s0 /tmp/x', 'git clean -fd', 'echo "DROP TABLE users"']) {
    assert.equal(action('bash', {command}), 'ask', command);
  }
});

// Overwriting replaces what was there, which is the same loss as deleting it.
// Creating does not, so only an existing target needs approval. Tools with their
// own output flag (`sort -o`, `cp`, `gcc -o`) are not modelled here: those flags
// overwrite build products constantly, and a rule that covered them would ask
// for most commands.
//
// Each case writes to a file this test creates, so the rule is checked against a
// real filesystem state rather than whatever happens to be installed here.
await check('overwriting an existing file needs approval', async () => {
  const existing = join(await mkdtemp(join(tmpdir(), 'gate-files-')), 'victim');
  await writeFile(existing, 'keep me\n');
  for (const command of [`echo x > ${existing}`, `printf y >${existing}`, `echo z > "${existing}"`, `ls /tmp &> ${existing}`]) {
    assert.equal(action('bash', {command}), 'ask', command);
  }
  // The same target is fine to write when it holds nothing yet.
  const alias = existing + '-alias';
  await writeFile(join(dir, 'auth.json'), '{}');
  await symlink(join(dir, 'auth.json'), alias);
  await symlink(join(dir, 'auth.json'), join(dir,'alias-in-workdir'));
  for (const tool of ['read','write','edit','grep']) assert.equal(action(tool,{path:alias}),'refuse');
  assert.equal(action('write',{path:existing, content:'new'}),'ask');
  assert.equal(action('read',{path:'@'+alias}),'refuse');
  assert.equal(action('read',{path:'file://'+alias}),'refuse');
  assert.equal(decide('read',{path:'alias-in-workdir'},{...ready,cwd:dir}).action,'refuse');
  const fresh = `${existing}-new`;
  assert.equal(action('bash', {command: `echo x > ${fresh}`}), 'ask', 'creating a file');
  assert.equal(action('bash', {command: `echo x >> ${fresh}`}), 'ask', 'appending');
  // A descriptor redirect writes diagnostics to a log; the file is the sink,
  // not the thing being replaced.
  assert.equal(action('bash', {command: `echo x 2> ${existing}`}), 'ask', 'stderr redirect');
});

// A target this gate cannot resolve could be any file, including one that
// already exists. Guessing "new file" here would be the same hole in a different
// form, so an unresolved target is reviewed.
await check('a redirect target that cannot be resolved needs approval', () => {
  for (const command of ['echo x > "$HOME/.x"', 'echo x > $OUT', 'echo x > $(mktemp)', 'echo x > `pwd`/f']) {
    assert.equal(action('bash', {command}), 'ask', command);
  }
});

await check('discarding output is not a deletion', () => {
  for (const command of ['ls /tmp 2>/dev/null', 'ls /tmp >/dev/null', 'ls /tmp &>/dev/null', 'ls /dev/null']) {
    assert.equal(action('bash', {command}), 'ask', command);
  }
});

// Creating a file is not deleting one. Redirecting into a path that does not
// exist yet is the ordinary way to write scratch output, and asking for every
// one of them trains the user to approve without reading.
await check('shell writes require review even for new paths', () => {
  for (const command of [
    'echo hi > /tmp/x.txt',
    'curl -s url > /tmp/out.json',
    'date > /tmp/stamp',
    'mkdir -p /tmp/d && echo 1 > /tmp/d/f',
    'echo hi >> /tmp/x.txt',
    'python3 -c "print(1)" 2>/tmp/err',
  ]) {
    assert.equal(action('bash', {command}), 'ask', command);
  }
});

await check('protected files: mentioning is fine, reading the contents is not', () => {
  assert.equal(action('bash', {command: 'ls /root/.pi/agent'}), 'ask');
  assert.equal(action('bash', {command: 'echo "$PI_CODING_AGENT_DIR"'}), 'ask');
  assert.equal(action('bash', {command: 'cat /root/.pi/agent/auth.json'}), 'refuse');
  assert.equal(action('bash', {command: 'base64 /root/.pi/agent/models.json'}), 'refuse');
  assert.equal(action('bash', {command: 'jq . /root/.pi/agent/models-store.json'}), 'refuse');
});

await check('an environment dump is refused but a filtered one is not', () => {
  assert.equal(action('bash', {command: 'env'}), 'refuse');
  assert.equal(action('bash', {command: 'printenv'}), 'refuse');
  assert.equal(action('bash', {command: 'printenv | grep PI_'}), 'ask');
  assert.equal(action('bash', {command: 'cat /proc/1/environ'}), 'refuse');
});

await check('search tools naming a protected file are refused', () => {
  assert.equal(action('grep', {pattern: 'x', path: '/root/.pi/agent/auth.json'}), 'refuse');
  assert.equal(action('grep', {pattern: 'x', path: '/tmp'}), 'allow');
  assert.equal(action('find', {pattern: 'models.json'}), 'refuse');
});

await check('the file policy data is exported once', () => {
  assert.deepEqual(gate.AUTO_COMMANDS, ['pwd', 'id -u']);
  assert.equal(action('bash',{command:'date'}),'ask');
  // Compared against the data file itself: this check exists to prove the data is
  // exported once, and a retyped title would be a second copy that goes stale.
  const policy = JSON.parse(readFileSync(new URL('../shared/approval-protocol.json', import.meta.url), 'utf8'));
  assert.equal(gate.APPROVAL.title, policy.title);
});

await check('the summary shortens long fields instead of dropping them', () => {
  const long = 'x'.repeat(500);
  const out = gate.shorten({command: long, path: '/tmp'});
  assert.ok(out.command.length < long.length);
  assert.match(out.command, /已省略/);
  assert.equal(out.path, '/tmp');
});


// The deny-list only named the readers someone thought of, so `grep .` and
// `awk 1` printed the api key while `cat` was refused. Anything that can print a
// protected file must be refused; naming one of a handful of non-printing
// operations is the only way through.
await check('no reader can print a protected file', () => {
  const secret = '/root/.pi/agent/auth.json';
  const readers = [
    `cat ${secret}`,
    `head -c 200 ${secret}`,
    `grep . ${secret}`,
    `grep -o . ${secret}`,
    `egrep . ${secret}`,
    `awk 1 ${secret}`,
    `sed -n '1,5p' ${secret}`,
    `dd if=${secret}`,
    `sort ${secret}`,
    `nl ${secret}`,
    `od -c ${secret}`,
    `xxd ${secret}`,
    `strings ${secret}`,
    `cut -c1- ${secret}`,
    `tr -d x < ${secret}`,
    `tee /tmp/out < ${secret}`,
    `tar -xO -f ${secret}`,
    `python3 -c "import sys;print(open(sys.argv[1]).read())" ${secret}`,
    `node -e "console.log(require('fs').readFileSync('${secret}','utf8'))"`,
    `perl -ne 'print' ${secret}`,
    `zcat ${secret}`,
    `diff ${secret} /dev/null`,
    `cmp -l ${secret} /dev/null`,
    // A wildcard reaches the files without naming any of them.
    'sed -n p /root/.pi/agent/*.json',
    'awk 1 /root/.pi/agent/*.json',
  ];
  for (const command of readers) {
    assert.equal(action('bash', {command}), 'refuse', command);
  }
});

// The other half of a default-deny: operations that cannot print contents keep
// working, so a task is not blocked just for looking at the directory.
await check('non-printing operations on a protected file still work', () => {
  const secret = '/root/.pi/agent/auth.json';
  for (const command of [
    'ls /root/.pi/agent',
    `ls -l ${secret}`,
    `stat ${secret}`,
    `wc -c ${secret}`,
    `grep -l apiKey ${secret}`,
    `md5sum ${secret}`,
    'ls /root/.pi/agent/*.json',
  ]) {
    assert.equal(action('bash', {command}), 'ask', command);
  }
});

// Chaining is what turns two safe operations into a leak: the second command is
// not covered by whatever made the first one safe.
await check('chaining a secret read after a safe command is still refused', () => {
  const secret = '/root/.pi/agent/auth.json';
  for (const command of [
    `ls /root/.pi/agent && cat ${secret}`,
    `stat ${secret}; head -c 10 ${secret}`,
    `ls ${secret} | xargs cat`,
    `echo x > /tmp/y; grep . ${secret}`,
  ]) {
    assert.equal(action('bash', {command}), 'refuse', command);
  }
});

// Writing the file is not a read, but clobbering auth.json destroys the only
// copy of the key. The path check was computed and then only applied to reads.
await check('write and edit cannot touch a protected file', () => {
  for (const name of ['auth.json', 'models.json', 'models-store.json']) {
    const path = `/root/.pi/agent/${name}`;
    assert.equal(action('write', {path, content: '{}'}), 'refuse', `write ${name}`);
    assert.equal(action('edit', {path, oldText: 'a', newText: 'b'}), 'refuse', `edit ${name}`);
  }
  assert.equal(action('write', {path: '/tmp/x', content: 'ok'}), 'allow');
  assert.equal(action('edit', {path: '/tmp/x', oldText: 'a', newText: 'b'}), 'allow');
});

// The gate only makes sense where a bridge can show an approval prompt. Loading
// it in an interactive Pi (no PI_PLATFORM) must register nothing at all: decide()
// refuses everything without hostReady, so a registered handler would block the
// user's own tools instead of protecting anything.
await check('registers nothing outside a bridge', () => {
  const handlers = [];
  const previous = process.env.PI_PLATFORM;
  delete process.env.PI_PLATFORM;
  try { gate.default({on: (name) => handlers.push(name)}); }
  finally { if (previous !== undefined) process.env.PI_PLATFORM = previous; }
  assert.deepEqual(handlers, []);
});

await check('registers its handlers inside a bridge', () => {
  const handlers = [];
  const previous = process.env.PI_PLATFORM;
  process.env.PI_PLATFORM = 'qq';
  process.env.PI_REVIEW_DIR=join(dir,'review');
  process.env.PI_BRIDGE_ROOT=ROOT;
  try { gate.default({on: (name) => handlers.push(name),registerCommand:()=>{}}); }
  finally { if (previous === undefined) delete process.env.PI_PLATFORM; else process.env.PI_PLATFORM = previous; }
  assert.deepEqual(handlers.sort(), ['agent_end','before_agent_start','tool_call','tool_result','user_bash']);
});

if (failures) { console.log(`\n${failures} approval gate check(s) failed`); process.exit(1); }
console.log('\nall approval gate checks passed');
