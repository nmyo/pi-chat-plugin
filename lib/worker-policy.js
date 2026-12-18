'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Only the launcher reads bridge settings. Drop supplementary groups and forbid
// privilege gains across exec before running any Pi or user-controlled code.
function isolate({worker, bridgeDir, common, executable, args, childEnv, session}) {
  const validId = n => Number.isSafeInteger(n) && n > 0 && n < 4294967295;
  if (process.platform !== 'linux' || process.getuid() !== 0 ||
      !validId(worker?.uid) || !validId(worker?.gid)) {
    throw Error('需要 Linux 特权启动器及平台专用的非零 worker.uid / worker.gid；拒绝以桥接身份执行任务');
  }
  const bridge = fs.realpathSync(bridgeDir);
  const root = fs.statSync(bridge);
  if (root.uid !== 0 || (root.mode & 0o077)) throw Error('桥接 agent 目录必须由 root 持有且权限为 0700');
  for (const dir of [common.agent_dir, common.work_dir, session]) {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || fs.realpathSync(dir) !== dir || st.uid !== worker.uid ||
        (st.mode & 0o077) || dir.startsWith(bridge + '/')) {
      throw Error('执行账号的 agent、工作和会话目录必须是独立、私有的真实绝对目录');
    }
  }
  if (!path.isAbsolute(executable)) throw Error('Pi 可执行文件需要绝对路径');
  const env = {HOME: common.work_dir, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
    PI_AGENT_DIR: common.agent_dir, PI_CODING_AGENT_DIR: common.agent_dir,
    PI_MODEL_STATE_FILE: path.join(common.agent_dir, 'model-state.json')};
  for (const k of ['PI_PLATFORM','PI_DEFAULT_PROVIDER','PI_DEFAULT_MODEL','PI_CHAT_USER','PI_CHAT_ID']) {
    if (childEnv[k] !== undefined) env[k] = childEnv[k];
  }
  return {command:'/usr/bin/setpriv', argv:[`--reuid=${worker.uid}`, `--regid=${worker.gid}`,
    '--clear-groups','--no-new-privs','--bounding-set=-all','--inh-caps=-all','--ambient-caps=-all','--',executable,...args], env};
}
module.exports = {isolate};
