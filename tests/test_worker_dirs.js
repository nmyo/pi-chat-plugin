'use strict';
// WeChat's bridge runs as root, but every `session_dir` is used by the low-privilege
// worker that actually runs Pi. A directory created by root (or by an older version)
// makes Pi fail with "cannot enter session directory" only when the first message
// arrives. These tests cover every place that hands a session directory to a worker:
// new `/wx` bindings, service preparation, bridge startup and doctor.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {prepareSessionDir, prepareUploadDir, inspectSessionDir, workerOf} = require('../lib/worker-dirs.js');
const {preparePlatform} = require('../lib/service-manager.js');
const {registerWeixin} = require('../lib/credentials.js');

const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-dirs-'));
  fs.chmodSync(dir, 0o755);
  return dir;
};
const WORKER = process.getuid() === 0
  ? {uid: 23003, gid: 23003}
  : {uid: process.getuid(), gid: process.getgid()};
const credential = (agent, name, body) => {
  const dir = path.join(agent, 'chat-bridge', 'credentials');
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  fs.chmodSync(path.join(agent, 'chat-bridge'), 0o700);
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(body), {mode: 0o600});
  return file;
};

test('prepareSessionDir gives session dirs to the worker and leaves state dirs bridge-owned', (t) => {
  const base = temp();
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const state = path.join(base, 'state');
  const shared = path.join(state, 'weixin-sessions');
  const session = path.join(shared, 'acct');
  fs.mkdirSync(session, {recursive: true, mode: 0o755});
  fs.writeFileSync(path.join(session, 'child.txt'), 'x');
  fs.chmodSync(path.join(session, 'child.txt'), 0o644);
  fs.chmodSync(state, 0o700);

  assert.equal(inspectSessionDir(session, {worker: WORKER}).ok, false, 'doctor notices the wrong owner/mode');
  prepareSessionDir(session, {worker: WORKER, stateDir: state, sharedBase: shared});

  const st = fs.statSync(session);
  assert.deepEqual([st.uid, st.gid, st.mode & 0o777], [WORKER.uid, WORKER.gid, 0o700]);
  const baseSt = fs.statSync(shared);
  assert.deepEqual([baseSt.uid, baseSt.gid, baseSt.mode & 0o777], [WORKER.uid, WORKER.gid, 0o700]);
  const stateSt = fs.statSync(state);
  assert.equal(stateSt.uid, process.getuid(), 'state_dir stays with the bridge');
  if (WORKER.uid !== process.getuid()) assert.ok(stateSt.mode & 0o001, 'only traversal is added to the state dir');
  assert.equal(fs.statSync(path.join(session, 'child.txt')).uid, WORKER.uid);
  assert.equal(inspectSessionDir(session, {worker: WORKER}).ok, true);

  const link = path.join(base, 'session-link');
  fs.symlinkSync(session, link);
  assert.throws(() => prepareSessionDir(link, {worker: WORKER}), /真实|规范/);
});

test('preparePlatform repairs every existing account session directory', (t) => {
  const base = temp();
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const state = path.join(base, 'state');
  const file = path.join(base, 'platforms.json');
  const accounts = ['a', 'b'].map((name) => ({
    account_file: path.join(base, name + '.json'),
    session_dir: path.join(state, 'weixin-sessions', name),
    state_dir: path.join(state, 'weixin', name),
  }));
  for (const entry of accounts) {
    fs.mkdirSync(entry.session_dir, {recursive: true, mode: 0o755});
    fs.mkdirSync(entry.state_dir, {recursive: true, mode: 0o755});
  }
  fs.writeFileSync(file, JSON.stringify({
    weixin: {worker: {...WORKER, work_dir: base, agent_dir: base}, accounts},
  }), {mode: 0o600});

  preparePlatform({platform: 'weixin', file, stateDir: state});

  for (const entry of accounts) {
    const st = fs.statSync(entry.session_dir);
    assert.deepEqual([st.uid, st.gid, st.mode & 0o777], [WORKER.uid, WORKER.gid, 0o700]);
    assert.equal(inspectSessionDir(entry.session_dir, {worker: WORKER}).ok, true);
    assert.equal(fs.statSync(entry.state_dir).uid, process.getuid(), 'state_dir is not handed to the worker');
  }
  assert.equal(workerOf(JSON.parse(fs.readFileSync(file, 'utf8')).weixin).uid, WORKER.uid);
});

test('/wx binding makes the new account session_dir worker-owned before service restart', (t) => {
  const base = temp();
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const agent = path.join(base, 'agent');
  fs.mkdirSync(agent, {mode: 0o700});
  const stateDir = path.join(base, 'state');
  const config = path.join(base, 'platforms.json');
  fs.writeFileSync(config, JSON.stringify({
    weixin: {worker: {...WORKER, work_dir: base, agent_dir: agent}},
  }), {mode: 0o600});
  const file = credential(agent, 'weixin-new.json', {
    token: 't', owner: 'wxid_new', baseUrl: 'https://ilinkai.weixin.qq.com',
  });

  registerWeixin({agentDir: agent, config, file, stateDir});

  const settings = JSON.parse(fs.readFileSync(config, 'utf8'));
  const entry = settings.weixin.accounts[0];
  assert.equal(entry.account_file, file);
  const st = fs.statSync(entry.session_dir);
  assert.deepEqual([st.uid, st.mode & 0o777], [WORKER.uid, 0o700]);
  assert.equal(inspectSessionDir(entry.session_dir, {worker: WORKER}).ok, true);
});

test('bridge startup repairs an old root-owned session directory', (t) => {
  const base = temp();
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const agent = path.join(base, 'agent');
  fs.mkdirSync(agent, {mode: 0o700});
  const state = path.join(base, 'state');
  const previous = {agent: process.env.PI_AGENT_DIR, state: process.env.PI_BRIDGE_STATE_DIR};
  process.env.PI_AGENT_DIR = agent;
  process.env.PI_BRIDGE_STATE_DIR = state;
  t.after(() => {
    if (previous.agent === undefined) delete process.env.PI_AGENT_DIR; else process.env.PI_AGENT_DIR = previous.agent;
    if (previous.state === undefined) delete process.env.PI_BRIDGE_STATE_DIR; else process.env.PI_BRIDGE_STATE_DIR = previous.state;
  });
  const file = credential(agent, 'weixin-old.json', {
    token: 't', owner: 'wxid_old', baseUrl: 'https://ilinkai.weixin.qq.com',
  });
  const session = path.join(state, 'weixin-sessions', 'old');
  const entry = {
    account_file: file,
    session_dir: session,
    state_dir: path.join(state, 'weixin', 'old'),
  };
  fs.mkdirSync(session, {recursive: true, mode: 0o755});
  const {openAccount} = require('../bridges/weixin.js');
  const api = {getUpdates: async () => ({}), sendText: async () => {}, withTyping: async (...args) => args.at(-1)()};
  const server = openAccount(entry, {api, abort: new AbortController(), worker: WORKER});
  try {
    assert.equal(inspectSessionDir(session, {worker: WORKER}).ok, true);
    assert.ok(fs.existsSync(path.join(entry.state_dir, 'bridge.lock')));
  } finally {
    server.close();
  }
});


test('prepareUploadDir leaves downloads root-owned but readable by the worker', (t) => {
  const base = temp();
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const state = path.join(base, 'state');
  const uploads = path.join(state, 'uploads', 'weixin');
  fs.mkdirSync(state, {mode: 0o700});

  prepareUploadDir(uploads, {worker: WORKER, stateDir: state});
  const st = fs.statSync(uploads);
  assert.equal(st.uid, process.getuid() === 0 ? 0 : WORKER.uid);
  if (process.getuid() === 0) assert.equal(st.gid, WORKER.gid);
  assert.equal(st.mode & 0o777, 0o750, 'worker can traverse/read, others cannot list');
  const stateSt = fs.statSync(state);
  assert.equal(stateSt.uid, process.getuid(), 'state_dir stays with the bridge');
  if (WORKER.uid !== process.getuid() && WORKER.gid !== process.getgid()) {
    assert.ok(stateSt.mode & 0o001, 'worker gets traversal to the uploads directory');
  }
  const link = path.join(base, 'uploads-link');
  fs.symlinkSync(uploads, link);
  assert.throws(() => prepareUploadDir(link, {worker: WORKER, stateDir: state}), /真实|规范/);
});
