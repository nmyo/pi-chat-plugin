'use strict';
// 微信的“多用户”不是名单。
//
// 其他两个平台是一个机器人服务很多人：一条消息带谁的 id，谁就在名单里。微信不是这
// 样——一个微信账号对应一个机器人，一次扫码得到一个 token 和一个 owner，这个 token
// 只能代表那个账号。所以“再加一个人”在微信上等于“再加一个机器人”，也就是账号文件多
// 一份，各有一套会话目录和状态目录，由一个桥接进程一起跑起来。
//
// 这条规则放在这里，是因为三处都要用同一条：桥接启动时读配置、`/wx` 扫码后写配置、
// `doctor` 检查配置。分开写就会有一处还认旧的 user_ids。

const path = require('node:path');
const FIELDS = ['account_file', 'session_dir', 'state_dir'];
const LEGACY = '一个微信账号就是一个机器人：把账号加进 accounts 后重启服务，`/wx` 扫码会自己追加一项。';

function entryError(index, field) {
  const where = Number.isInteger(index) ? `weixin.accounts[${index}].${field}` : `weixin.${field}`;
  return `${where} 必须是非空字符串，指向${field === 'account_file' ? '扫码得到的账号文件' : '这个账号自己的目录'}。${LEGACY}`;
}

// A directory name is derived from the account file, so two different files cannot
// share one state directory (the lock in there refuses a second process anyway, but
// the failure would be a confusing "the bridge may still be running").
function accountName(file) {
  const base = path.basename(String(file)).replace(/\.json$/, '');
  return /^[A-Za-z0-9_-]{1,64}$/.test(base)
    ? base
    : require('node:crypto').createHash('sha256').update(String(file)).digest('hex').slice(0, 16);
}

// Where a newly bound account keeps its own conversation state.
function dirsFor(stateDir, file) {
  const name = accountName(file);
  return {
    session_dir: path.join(stateDir, 'weixin-sessions', name),
    state_dir: path.join(stateDir, 'weixin', name),
  };
}

function checkEntry(entry, index) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw Error(`weixin.accounts[${index}] 必须是对象，含 ${FIELDS.join('、')}。${LEGACY}`);
  }
  for (const field of FIELDS) {
    const value = entry[field];
    if (typeof value !== 'string' || !value.trim()) throw Error(entryError(index, field, value));
  }
  return { account_file: entry.account_file, session_dir: entry.session_dir, state_dir: entry.state_dir };
}

// `allowEmpty` is for the moment before the first scan: there is no account yet, and
// that is a fact to act on rather than an error to report.
function readAccounts(section, { allowEmpty = false } = {}) {
  if (section !== undefined && (typeof section !== 'object' || section === null || Array.isArray(section))) {
    throw Error('platforms.json 里的 weixin 段必须是对象。');
  }
  const record = section || {};
  // Refusing the old key is deliberate: silently ignoring it would leave the operator
  // believing those people are served, while a WeChat bot only ever talks to the
  // account that scanned it.
  if (record.user_ids !== undefined) {
    throw Error('weixin.user_ids 不再使用：微信一个账号对应一个机器人，加人请再扫码加一个账号（/wx）。');
  }
  if (record.accounts !== undefined) {
    if (!Array.isArray(record.accounts)) throw Error(`weixin.accounts 必须是数组，每项含 ${FIELDS.join('、')}。${LEGACY}`);
    if (!record.accounts.length && !allowEmpty) throw Error(`weixin.accounts 是空的：先在本机终端用 /wx 扫码绑定一个微信账号。${LEGACY}`);
    return record.accounts.map(checkEntry);
  }
  // The single-account layout every existing install has: one trio at the top level.
  if (record.account_file) return [checkEntry(record, undefined)];
  if (allowEmpty) return [];
  throw Error('微信还没有绑定账号：在本机终端用 /wx 扫码绑定，扫码后会自动写进 weixin.accounts。');
}

// Appends a scanned account. The first one keeps the legacy layout's own directories,
// so an install that already has a conversation does not lose it by gaining a second.
// `defaults` is where the single-account layout put those two directories.
function addAccount(section, { file, stateDir }) {
  const record = { ...(section || {}) };
  const accounts = readAccounts(record, { allowEmpty: true });
  const dirs = accounts.length || !(record.session_dir && record.state_dir)
    ? dirsFor(stateDir, file)
    : { session_dir: record.session_dir, state_dir: record.state_dir };
  accounts.push({ account_file: file, session_dir: dirs.session_dir, state_dir: dirs.state_dir });
  delete record.account_file;
  delete record.session_dir;
  delete record.state_dir;
  record.accounts = accounts;
  return record;
}

// Removing a bot is not a whitelist edit; it takes the whole account out, because
// there is nothing left of it to serve.
function removeAccount(section, { file }) {
  const record = { ...(section || {}) };
  const accounts = readAccounts(record, { allowEmpty: true });
  const kept = accounts.filter(entry => entry.account_file !== file);
  if (kept.length === accounts.length) return { removed: false, section: record, accounts };
  if (!kept.length) throw Error('这是最后一个微信账号：删掉它微信桥接就没有机器人可跑了；要停微信用 /wx stop。');
  delete record.account_file;
  delete record.session_dir;
  delete record.state_dir;
  record.accounts = kept;
  return { removed: true, section: record, accounts: kept };
}

module.exports = { FIELDS, readAccounts, dirsFor, accountName, addAccount, removeAccount };
