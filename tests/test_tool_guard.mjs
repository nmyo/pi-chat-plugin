import {symlink, copyFile, mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';

const ROOT = new URL('..', import.meta.url).pathname;
const dir = await mkdtemp(join(tmpdir(), 'gate-'));
await copyFile(join(ROOT, 'extensions/tool-guard.mjs'), join(dir, 'tool-guard.mjs'));
const gate = await import(join(dir, 'tool-guard.mjs'));
const {decide} = gate;

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log('ok   ' + name); }
  catch (e) { failures++; console.log('FAIL ' + name + '\n     ' + e.message); }
}
const action = (tool,input) => decide(tool,input).action;
await check('reading a protected file is refused', () => {
  for (const name of ['auth.json', 'models.json', 'models-store.json']) {
    const d = decide('read', {path: `/root/.pi/agent/${name}`});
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

await check('ordinary commands and existing file changes run directly',async()=>{
  const path=join(dir,'example'); await writeFile(path,'old');
  for(const command of ['git status','pwd && date','rm example']) assert.equal(action('bash',{command}),'allow');
  for(const tool of ['write','edit']) assert.equal(action(tool,{path}),'allow');
  const link=join(dir,'link'); await symlink('/root/.ssh',link);
  assert.equal(action('read',{path:link}),'refuse');
  assert.equal(action('bash',{command:'cat .env'}),'refuse');
});
await check('protected files: mentioning is fine, reading the contents is not', () => {
  assert.equal(action('bash', {command: 'ls /root/.pi/agent'}), 'allow');
  assert.equal(action('bash', {command: 'echo "$PI_CODING_AGENT_DIR"'}), 'allow');
  assert.equal(action('bash', {command: 'cat /root/.pi/agent/auth.json'}), 'refuse');
  assert.equal(action('bash', {command: 'base64 /root/.pi/agent/models.json'}), 'refuse');
  assert.equal(action('bash', {command: 'jq . /root/.pi/agent/models-store.json'}), 'refuse');
});

await check('an environment dump is refused but a filtered one is not', () => {
  assert.equal(action('bash', {command: 'env'}), 'refuse');
  assert.equal(action('bash', {command: 'printenv'}), 'refuse');
  assert.equal(action('bash', {command: 'printenv | grep PI_'}), 'allow');
  assert.equal(action('bash', {command: 'cat /proc/1/environ'}), 'refuse');
});

await check('search tools naming a protected file are refused', () => {
  assert.equal(action('grep', {pattern: 'x', path: '/root/.pi/agent/auth.json'}), 'refuse');
  assert.equal(action('grep', {pattern: 'x', path: '/tmp'}), 'allow');
  assert.equal(action('find', {pattern: 'models.json'}), 'refuse');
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
    assert.equal(action('bash', {command}), 'allow', command);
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

await check('registers nothing outside a bridge', () => {
  const handlers = [];
  const previous = process.env.PI_PLATFORM;
  delete process.env.PI_PLATFORM;
  try { gate.default({on: (name) => handlers.push(name)}); }
  finally { if (previous !== undefined) process.env.PI_PLATFORM = previous; }
  assert.deepEqual(handlers, []);
});

await check('bridge guard blocks secrets without prompting for ordinary commands',async()=>{
  const handlers={}; process.env.PI_PLATFORM='qq';
  gate.default({on:(name,fn)=>{handlers[name]=fn;}});
  const run=command=>handlers.tool_call({toolName:'bash',input:{command}},{cwd:dir});
  assert.equal(await run('git status'),undefined);
  assert.equal((await run('cat .env')).block,true);
  process.env.PI_QQ_GROUP='1';
  assert.equal((await run('pwd')).block,true);
});
if (failures) process.exitCode=1;
