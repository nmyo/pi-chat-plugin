'use strict';
// `doctor` is answered as data, and the answer it used to give about extra accounts
// was true of one platform only: a malformed `qq.user_ids` or `weixin.user_ids` made
// the bridge exit with one line at startup while `doctor` still said the host was
// ready. Telegram and QQ are the platforms with a list; WeChat has one bot per scanned
// account, so what can be wrong there is an account entry, not a user id -- and that
// is asked about separately here.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// `config.platformConfig` is read when lib/config.js loads, so the file has to be in
// place before the module is required.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diagnose-'));
const platforms = path.join(dir, 'platforms.json');
process.env.PI_PLATFORM_CONFIG = platforms;
process.env.PI_BRIDGE_CONFIG = '';
const {diagnose} = require('../lib/diagnose.js');

const account = (name, owner) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify({token: 'token-' + name, owner, baseUrl: 'https://ilinkai.weixin.qq.com'}));
  return file;
};

function settings({userIds, weixin = {account_file: account('account.json', 'wxid_owner'),
                                         session_dir: path.join(dir, 'wx-sessions'),
                                         state_dir: path.join(dir, 'wx-state')}, qqExtra = {}} = {}) {
  const sessions = path.join(dir, 'sessions');
  return {
    telegram: {user_id: 42, token_file: path.join(dir, 'token'), session_dir: sessions},
    qq: {appid_file: path.join(dir, 'appid'), secret_file: path.join(dir, 'secret'),
         user_openid_file: path.join(dir, 'owner'), session_dir: sessions + '-qq',
         ...(userIds ? {user_ids: userIds} : {}), ...qqExtra},
    weixin: {...weixin, ...(userIds ? {user_ids: userIds} : {})},
  };
}

function items(options, platformsChecked = ['qq', 'weixin']) {
  fs.writeFileSync(platforms, JSON.stringify(settings(options)));
  return diagnose({platforms: platformsChecked});
}

function itemFor(options, id, platformsChecked) {
  return items(options, platformsChecked).find((item) => item.id === id);
}

test('QQ lists grant nothing and invalid group bindings are rejected', () => {
  const legacy=itemFor({userIds:['other']}, 'qq.user_ids');
  assert.match(legacy.detail,/不再授权/);
  const binding={appid:'app',owner:'admin',group_openid:'team'};
  const check=groups=>itemFor({qqExtra:{groups}},'qq.groups');
  assert.equal(check([binding]).ok,true);
  for(const bad of [{},[{}],[binding,binding]]) assert.equal(check(bad).ok,false);
});

test('a Telegram list of negative or fractional ids is refused', () => {
  const withList = (userIds) => {
    // Written directly: the helper rewrites the file, which would drop the list
    // under test before it is read.
    const base = settings();
    fs.writeFileSync(platforms, JSON.stringify({
      ...base,
      telegram: userIds === undefined ? base.telegram : {...base.telegram, user_ids: userIds},
    }));
    return diagnose({platforms: ['telegram']}).find((item) => item.id === 'telegram.user_ids');
  };
  assert.equal(withList(undefined), undefined, 'no list, nothing to report');
  for (const bad of [[0], [-1], [1.5], ['42'], [true]]) {
    const item = withList(bad);
    assert.equal(item.ok, false, `refused: ${JSON.stringify(bad)}`);
    assert.equal(item.blocking, true);
  }
  assert.equal(withList([42, 7]).ok, true, 'real ids are accepted');
});

test('no user_ids at all reports nothing: a single-account install is not broken', () => {
  const ids = items({}).map((item) => item.id);
  assert.ok(!ids.includes('qq.user_ids'));
});

test('the single-account WeChat layout is checked as one bot', () => {
  // The layout every existing install has: one account file at the top of the
  // section. It must keep being accepted now that accounts can also be a list.
  const list = items({});
  const count = list.find((item) => item.id === 'weixin.accounts');
  assert.ok(count && count.ok, 'the account is counted');
  assert.match(count.detail, /1 个微信账号/);
  // 旧布局没有 `accounts` 这个键，报错也不能报成 accounts[0]：那份配置里没有这个字段，
  // 运维会照着去改一个不存在的位置。
  assert.ok(list.find((item) => item.id === 'weixin.account_file').ok);
  assert.ok(!list.some((item) => item.id.startsWith('weixin.accounts[')));
});

test('a WeChat account with an unusable file blocks, naming that entry', () => {
  const weixin = {accounts: [{account_file: path.join(dir, 'missing.json'),
                             session_dir: path.join(dir, 's1'), state_dir: path.join(dir, 'd1')}]};
  const item = itemFor({weixin}, 'weixin.accounts[0].account_file');
  assert.equal(item.ok, false, 'a missing account file is not a ready host');
  assert.match(item.detail, /不存在/);
});

test('two bots sharing one state directory is reported, because the lock would fail later', () => {
  // The second process on a shared state directory trips the bridge lock at startup;
  // doctor should say so before the service dies.
  const shared = path.join(dir, 'shared-state');
  const weixin = {accounts: [
    {account_file: account('a.json', 'wxid_a'), session_dir: path.join(dir, 'sa'), state_dir: shared},
    {account_file: account('b.json', 'wxid_b'), session_dir: path.join(dir, 'sb'), state_dir: shared},
  ]};
  const item = itemFor({weixin}, 'weixin.accounts[1].state_dir.duplicate');
  assert.equal(item.ok, false);
  assert.equal(item.blocking, true);
});

test('a WeChat session directory that the worker cannot enter is reported; doctor does not repair it', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'diagnose-worker-'));
  fs.chmodSync(base, 0o755);
  const worker = process.getuid() === 0
    ? {uid: 23003, gid: 23003}
    : {uid: process.getuid(), gid: process.getgid()};
  const session = path.join(base, 's');
  fs.mkdirSync(session, {mode: 0o755});
  const weixin = {
    worker: {...worker, work_dir: base, agent_dir: base},
    accounts: [{account_file: account('worker.json', 'wxid_worker'), session_dir: session, state_dir: path.join(base, 'd')}],
  };
  try {
    const before = itemFor({weixin}, 'weixin.accounts[0].session_dir');
    assert.equal(before.ok, false);
    assert.equal(before.blocking, true);
    if (process.getuid() === 0) fs.chownSync(session, worker.uid, worker.gid);
    fs.chmodSync(session, 0o700);
    const after = itemFor({weixin}, 'weixin.accounts[0].session_dir');
    assert.equal(after.ok, true);
  } finally {
    fs.rmSync(base, {recursive: true, force: true});
  }
});

test('weixin.user_ids is refused: WeChat has accounts, not a list of people', () => {
  const item = itemFor({userIds: [123]}, 'weixin.accounts');
  assert.equal(item.ok, false);
  assert.equal(item.blocking, true);
  assert.match(item.detail, /user_ids/);
  assert.match(item.fix, /\/wx/);
});

test.after(() => fs.rmSync(dir, {recursive: true, force: true}));
