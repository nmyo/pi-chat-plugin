'use strict';
// Worker task directories have one owner: the low-privilege account that runs Pi.
// The bridge stays root, but every `session_dir` handed to a worker must be a real
// directory owned by that uid (gid too, for consistency) and private. New bindings
// and service restarts repair directories created by an older version or by root.
const fs = require('node:fs');
const path = require('node:path');

const validId = n => Number.isSafeInteger(n) && n > 0 && n < 4294967295;

function workerOf(section) {
  const w = section && typeof section === 'object' ? section.worker : null;
  return w && validId(w.uid) && validId(w.gid) ? {uid: w.uid, gid: w.gid} : null;
}

function ensureRealDirectory(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw Error(`worker 会话目录必须是绝对路径：${dir}`);
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== dir) {
    throw Error(`worker 会话目录必须是真实、规范的目录：${dir}`);
  }
  return st;
}

function isTraversable(st, worker) {
  if (st.uid === worker.uid) return (st.mode & 0o100) !== 0;
  if (st.gid === worker.gid) return (st.mode & 0o010) !== 0;
  return (st.mode & 0o001) !== 0;
}

function traversalIssue(dir, worker) {
  let current = path.dirname(dir);
  for (;;) {
    const st = fs.lstatSync(current);
    if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(current) !== current) {
      return `worker 会话目录的上级路径必须是真实目录：${current}`;
    }
    if (!isTraversable(st, worker)) {
      return `worker uid=${worker.uid} 无法穿越上级目录 ${current}（需要匹配属主/属组并带执行权限）`;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function chownTree(dir, worker) {
  fs.chownSync(dir, worker.uid, worker.gid);
  for (const name of fs.readdirSync(dir)) {
    const child = path.join(dir, name);
    const st = fs.lstatSync(child);
    if (st.isSymbolicLink()) { fs.lchownSync(child, worker.uid, worker.gid); continue; }
    if (st.isDirectory()) { chownTree(child, worker); continue; }
    fs.chownSync(child, worker.uid, worker.gid);
  }
}

function ensureWorkerOwned(dir, worker) {
  const st = fs.lstatSync(dir);
  if (st.uid !== worker.uid || st.gid !== worker.gid || (st.mode & 0o077) !== 0) {
    chownTree(dir, worker);
    fs.chmodSync(dir, 0o700);
  }
}

// `sharedBase` is WeChat's `weixin-sessions` parent: every account has a child
// session directory there, so the parent itself must be worker-owned and 0700 too.
function prepareSessionDir(dir, {worker, stateDir, sharedBase} = {}) {
  ensureRealDirectory(dir);
  if (!worker) return;
  if (sharedBase) {
    const base = path.resolve(sharedBase);
    if (dir === base || path.dirname(dir) === base) {
      ensureRealDirectory(base);
      if (base !== dir) ensureWorkerOwned(base, worker);
    }
  }
  ensureWorkerOwned(dir, worker);
  // A missing execute bit on the root-owned state directory is a common fresh-install
  // failure. Add only the minimal traversal bit; never make state data world-readable.
  const state = stateDir ? path.resolve(stateDir) : null;
  if (state) {
    const issue = traversalIssue(dir, worker);
    if (issue && dir.startsWith(state + path.sep)) {
      const st = fs.lstatSync(state);
      if (st.isDirectory() && !st.isSymbolicLink() && fs.realpathSync(state) === state &&
          (st.uid === process.getuid() || process.getuid() === 0)) {
        const bit = st.uid === worker.uid ? 0o100 : st.gid === worker.gid ? 0o010 : 0o001;
        fs.chmodSync(state, st.mode | bit);
      }
    }
  }
  const issue = traversalIssue(dir, worker);
  if (issue) throw Error(issue);
}

// Downloaded attachments are read by the low-privilege worker, while the bridge
// (root) writes them. The platform directory is root:<worker gid> 0750 and each
// file root:<gid> 0640; only traversal (not listing) is added to its ancestors.
function prepareUploadDir(dir, {worker, stateDir} = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw Error(`上传目录必须是绝对路径：${dir}`);
  fs.mkdirSync(dir, {recursive: true, mode: worker ? 0o750 : 0o700});
  let st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== dir) {
    throw Error(`上传目录必须是真实、规范的目录：${dir}`);
  }
  if (worker) {
    const base = stateDir ? path.resolve(stateDir) : null;
    if (base) {
      for (let current = path.dirname(dir); current === base || current.startsWith(base + path.sep); current = path.dirname(current)) {
        const parent = fs.lstatSync(current);
        if (!parent.isDirectory() || parent.isSymbolicLink() || fs.realpathSync(current) !== current) {
          throw Error(`上传目录的上级路径必须是真实目录：${current}`);
        }
        if (!isTraversable(parent, worker)) {
          const bit = parent.uid === worker.uid ? 0o100 : parent.gid === worker.gid ? 0o010 : 0o001;
          fs.chmodSync(current, parent.mode | bit);
        }
        if (current === base) break;
      }
    }
    if (process.getuid?.() === 0) fs.chownSync(dir, 0, worker.gid);
    st = fs.lstatSync(dir);
    if (st.uid !== 0 && st.uid !== worker.uid) throw Error(`上传目录必须归 root 或 worker 所有：${dir}`);
    fs.chmodSync(dir, 0o750);
    const issue = traversalIssue(dir, worker);
    if (issue) throw Error(issue);
    return;
  }
  fs.chmodSync(dir, 0o700);
}

function inspectSessionDir(dir, {worker} = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return {ok: false, detail: `${dir} 不是绝对路径`};
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== dir) {
      return {ok: false, detail: `${dir} 不是真实、规范的目录`};
    }
    if (worker) {
      if (st.uid !== worker.uid || (st.mode & 0o077) !== 0) {
        return {ok: false, detail: `${dir} 需归 worker uid=${worker.uid} 所有且权限 0700（当前 uid=${st.uid} mode=0${(st.mode & 0o777).toString(8)}）`};
      }
      const issue = traversalIssue(dir, worker);
      if (issue) return {ok: false, detail: issue};
    }
    return {ok: true, detail: dir};
  } catch (error) {
    return {ok: false, detail: error.code === 'ENOENT' ? `${dir} 不存在` : error.message};
  }
}

module.exports = {workerOf, prepareSessionDir, prepareUploadDir, inspectSessionDir};
