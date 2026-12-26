'use strict';
// 一个账号一个位置。
//
// 两个微信机器人共用一个进程，但不能共用一个长轮询位置：光标（cursor）是"我看到哪
// 条消息了"，共用就变成一个机器人把另一个机器人的消息读走——包括消息里带的对话上下
// 文。所以光标文件和循环都按账号分开，这里只负责"一个账号的收-存-分发"。

const fs = require('node:fs');
const path = require('node:path');

function readCursor(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).cursor || '';
  } catch (error) {
    // 第一次运行没有光标文件，这不是错误。
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

function writeCursor(file, cursor) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = path.join(path.dirname(file), `cursor.${process.pid}.tmp`);
  fs.writeFileSync(temp, JSON.stringify({ cursor }), { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, file);
}

// `onMessage` may answer for a long time; the loop must keep reading so one long
// turn does not stall the other conversations of the same bot. Failures are logged
// without the message content: a reply problem is not a reason to stop reading.
async function poll({ account, cursorPath, api, onMessage, abort, log = () => {}, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  let cursor = readCursor(cursorPath);
  const active = new Set();
  try {
    while (!abort.signal.aborted) {
      let batch;
      try {
        batch = await api.getUpdates(account, cursor, abort.signal);
        if (!batch || typeof batch !== 'object' || Array.isArray(batch) ||
            (batch.msgs != null && (!Array.isArray(batch.msgs) || batch.msgs.some(m=>!m || typeof m!=='object' || Array.isArray(m))))) {
          throw Error('微信批次无效');
        }
      } catch (error) {
        if (abort.signal.aborted) break;
        log('接收失败，5 秒后重试',error);
        await sleep(5000);
        continue;
      }
      if (typeof batch.get_updates_buf === 'string') {
        writeCursor(cursorPath, batch.get_updates_buf);
        cursor = batch.get_updates_buf;
      }
      for (const msg of batch.msgs || []) {
        const task = onMessage(msg).catch(() => log('消息处理或回复失败'));
        active.add(task);
        task.finally(() => active.delete(task));
      }
    }
  } finally {
    await Promise.allSettled([...active]);
  }
}

module.exports = { poll, readCursor, writeCursor };
