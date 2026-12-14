'use strict';
// `doctor` is answered as data, and the answer it used to give about extra accounts
// was true of one platform only: a malformed `qq.user_ids` or `weixin.user_ids` made
// the bridge exit with one line at startup while `doctor` still said the host was
// ready. Both sides are checked here against a real platforms.json on disk.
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

function settings(userIds) {
  const sessions = path.join(dir, 'sessions');
  return {
    telegram: {user_id: 42, token_file: path.join(dir, 'token'), session_dir: sessions},
    qq: {appid_file: path.join(dir, 'appid'), secret_file: path.join(dir, 'secret'),
         user_openid_file: path.join(dir, 'owner'), session_dir: sessions + '-qq',
         ...(userIds ? {user_ids: userIds} : {})},
    weixin: {account_file: path.join(dir, 'account'), session_dir: sessions + '-wx',
             state_dir: sessions + '-wx-state', ...(userIds ? {user_ids: userIds} : {})},
  };
}

function items(userIds, platformsChecked = ['qq', 'weixin']) {
  fs.writeFileSync(platforms, JSON.stringify(settings(userIds)));
  return diagnose({platforms: platformsChecked});
}

function itemFor(userIds, id) {
  return items(userIds).find((item) => item.id === id);
}

test('a malformed qq.user_ids blocks a doctor that would otherwise say ready', () => {
  const item = itemFor('owner1', 'qq.user_ids');
  assert.ok(item, 'the list is reported at all');
  assert.equal(item.ok, false, 'a string is not a list');
  assert.equal(item.blocking, true, 'the bridge will not start on it, so it blocks');
  assert.match(item.fix, /docs\/deployment\.md/, 'the fix names the section that explains the field');
});

test('a malformed weixin.user_ids is reported the same way', () => {
  const item = itemFor([123], 'weixin.user_ids');
  assert.equal(item.ok, false, 'a number is not a WeChat account id');
  assert.equal(item.blocking, true);
});

test('a list of account ids is accepted and counted', () => {
  const item = itemFor(['owner1', 'guest+1=='], 'qq.user_ids');
  assert.equal(item.ok, true, 'QQ openids and WeChat ids are tokens, not numbers');
  assert.match(item.detail, /2 个额外用户/);
});

test('a Telegram list of negative or fractional ids is refused', () => {
  const withList = (userIds) => {
    // Written directly: the helper rewrites the file, which would drop the list
    // under test before it is read.
    const base = settings(undefined);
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
  fs.writeFileSync(platforms, JSON.stringify(settings(undefined)));
  const ids = items(undefined).map((item) => item.id);
  assert.ok(!ids.includes('qq.user_ids') && !ids.includes('weixin.user_ids'));
});

test.after(() => fs.rmSync(dir, {recursive: true, force: true}));
