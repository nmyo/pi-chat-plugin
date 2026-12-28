'use strict';
// One description of "is this host ready", shared by `check`, `doctor` and the
// agent-facing commands.
//
// A bridge that is not configured fails at startup, which is too late to be
// useful: by then systemd is restarting it in a loop and the only clue is one
// line in the journal. This module answers the same questions before a bridge
// ever starts, and answers them as data, because the caller may be a script
// rather than a person. Human text is rendered from the same list, so the two
// can never disagree about what is missing.
const fs = require('fs');
const path = require('path');
const {execFileSync} = require('child_process');
const {workerOf, inspectSessionDir} = require('./worker-dirs');

const ROOT = path.join(__dirname, '..');

// Each item is one verifiable statement about the host. `fix` is what to do when
// it fails; `blocking` marks the ones that stop a bridge from starting at all, so
// a caller can tell "not ready" from "ready but suboptimal".
function diagnose(options = {}) {
  const defaultsPath = process.env.PI_DEFAULTS_FILE || path.join(ROOT, 'pi-defaults.json');
  const items = [];
  const add = (id, ok, detail, fix, extra = {}) => {
    items.push({id, ok: !!ok, detail, ...(ok ? {} : {fix}), ...extra});
  };

  // Files the package must contain. A missing one means the copy is broken, not
  // that the host is misconfigured, so these are reported first.
  const payload = ['bridges/telegram.py', 'bridges/qq.js', 'shared/status.py',
                   'shared/media.py', 'shared/retention.py', 'extensions/session-manager.mjs',
                   'extensions/tool-guard.mjs',
                   'commands.json', 'shared/media-prompts.json'];
  const missing = payload.filter((rel) => !fs.existsSync(path.join(ROOT, rel)));
  add('package', missing.length === 0,
      missing.length ? `缺少 ${missing.join(', ')}` : '文件齐全',
      '重新安装：git pull 后重新运行 pi install .', {blocking: true, missing});

  // Interpreters. Both are overridable, so report the one that will be used.
  for (const [key, label] of [['node', 'node'], ['python', 'python']]) {
    const binary = require('./config').config[key];
    let ok = false;
    let detail = `${binary} 不可执行`;
    try {
      fs.accessSync(binary, fs.constants.X_OK);
      ok = fs.statSync(binary).isFile();
      detail = binary;
    } catch { /* detail already set */ }
    add(label, ok, detail, `在 pi-defaults.json 里把 ${key} 指向可执行文件，或用 PI_${key.toUpperCase()} 指定`,
        {blocking: true});
  }

  // pi-defaults.json drives how the bridge launches Pi. It is absent until the
  // host is set up, which is the most common first failure.
  const defaultsExists = fs.existsSync(defaultsPath);
  add('defaults', true, defaultsExists ? defaultsPath : '使用自动发现的 Pi 启动参数',
      '', {blocking: false, path: defaultsPath});

  if (defaultsExists) {
    let settings = null;
    try {
      settings = JSON.parse(fs.readFileSync(defaultsPath, 'utf8'));
    } catch (error) {
      add('defaults.json', false, `不是合法 JSON：${error.message}`, '修正 JSON 语法', {blocking: true});
    }
    if (settings && typeof settings === 'object') {
      for (const key of ['cli', 'work_dir', 'agent_dir']) {
        const value = settings[key];
        if (value !== undefined) add(`defaults.${key}`, typeof value === 'string' && value.length > 0,
            typeof value === 'string' && value.length ? value : '未设置',
            `修正 ${defaultsPath} 中的 ${key}，或删除该覆盖项`, {blocking: true});
      }
      // The Pi CLI is the thing the bridge spawns; a wrong path here surfaces
      // only when a user sends the first message, so it is worth checking now.
      if (settings.cli) {
        let ok = false;
        try { fs.accessSync(settings.cli, fs.constants.X_OK); ok = fs.statSync(settings.cli).isFile(); } catch { /* stays false */ }
        add('pi-cli', ok, ok ? settings.cli : `${settings.cli} 不存在或不可执行`,
            '把 cli 指向 Pi 的入口文件（command -v pi 然后 readlink -f）', {blocking: true});
      }
      for (const key of ['work_dir', 'agent_dir']) {
        if (settings[key]) {
          const ok = fs.existsSync(settings[key]);
          add(`${key}-exists`, ok, ok ? settings[key] : `${settings[key]} 不存在`,
              `创建这个目录，或在 ${defaultsPath} 里改 ${key}`, {blocking: key === 'work_dir'});
        }
      }
    } else if (defaultsExists) {
      add('defaults.json', false, '不是一个 JSON 对象', '写出一个 JSON 对象', {blocking: true});
    }
  }

  // Platform records and the credentials they point at. A missing credential is
  // the one failure a person must resolve: it cannot be invented here.
  const {readSettings, config} = require('./config');
  const {readAccounts} = require('./weixin-accounts');
  let settings = null;
  add('platform-config', !!process.env.PI_BRIDGE_CONFIG || fs.existsSync(config.platformConfig),
      process.env.PI_BRIDGE_CONFIG ? '来自 PI_BRIDGE_CONFIG' : config.platformConfig,
      '创建 platforms.json（字段见 docs/deployment.md 第 3 节），或用 PI_BRIDGE_CONFIG 传 JSON',
      {blocking: true});
  try {
    settings = readSettings();
  } catch (error) {
    add('platform-config.json', false, error.message, '修正上面的问题', {blocking: true});
  }

  const CREDENTIALS = {
    telegram: [['user_id', '用户 ID'], ['token_file', 'bot token'], ['session_dir', '会话目录']],
    qq: [['appid_file', 'AppID'], ['secret_file', 'AppSecret'], ['user_openid_file', 'owner openid'], ['session_dir', '会话目录']],
  };
  // An empty --platform list means "all of them", not "none": `[] || keys` is a
  // classic way to skip the whole loop and report ready without checking
  // anything, which is the worst possible answer for a readiness command.
  const platforms = options.platforms && options.platforms.length
    ? options.platforms
    : ['telegram', 'qq', ...(settings?.weixin ? ['weixin'] : [])];
  for (const platform of platforms) {
    const record = settings ? settings[platform] : null;
    if (record) {
      const w = record.worker;
      const valid = [w?.uid,w?.gid].every(n=>Number.isSafeInteger(n) && n>0 && n<4294967295)
        && [w?.work_dir,w?.agent_dir].every(v=>typeof v==='string' && path.isAbsolute(v));
      add(platform+'.worker', valid, valid ? '已声明执行账号（实际权限需另验）' : '缺少有效的低权限执行配置',
          '按 HARDENING.md 配置 worker，未配置时任务将拒绝启动', {blocking:true});
    }
    // WeChat is not a section of one bot with a list of people: every scanned account
    // is a whole bot with its own directories. It needs its own branch before the
    // field list below, which only describes the two list-based platforms.
    if (platform === 'weixin') {
      add('weixin-section', record && typeof record === 'object', record ? '已配置' : 'platforms.json 里没有 weixin 这一段',
          '加上 weixin 段，然后在本机终端用 /wx 扫码绑定一个账号', {blocking: true});
      if (!record || typeof record !== 'object') continue;
      let accounts = [];
      try { accounts = readAccounts(record); }
      catch (error) {
        add('weixin.accounts', false, error.message, '一个微信账号就是一个机器人：在本机终端用 /wx 扫码，配置里会自动追加一项', {blocking: true});
        continue;
      }
      add('weixin.accounts', true, `${accounts.length} 个微信账号`, '', {});
      // 旧布局（顶层三个字段）的那一台仍然用旧名字报错：`weixin.account_file` 是
      // 运维手上那份配置里真实存在的字段，说成 accounts[0] 会让他去找一个不存在的键。
      const legacy = !Array.isArray(record.accounts);
      const seen = new Set();
      const worker = workerOf(record);
      accounts.forEach((entry, index) => {
        const prefix = legacy ? 'weixin' : `weixin.accounts[${index}]`;
        let ok = false, detail = entry.account_file;
        try {
          const account = JSON.parse(fs.readFileSync(entry.account_file, 'utf8'));
          const u = new URL(account.baseUrl);
          ok = typeof account.owner === 'string' && !!account.owner && typeof account.token === 'string' && !!account.token
            && u.protocol === 'https:' && !u.port && !u.username && !u.password && (u.hostname === 'weixin.qq.com' || u.hostname.endsWith('.weixin.qq.com'));
        } catch (error) { detail = error.code === 'ENOENT' ? `${entry.account_file} 不存在` : '账号文件无效'; }
        add(`${prefix}.account_file`, ok, ok ? '微信账号文件有效' : detail, '在本机终端用 /wx 重新扫码绑定这个账号', {blocking: true});
        for (const dirField of ['session_dir', 'state_dir']) {
          if (dirField === 'session_dir' && worker) {
            const own = inspectSessionDir(entry[dirField], {worker});
            add(`${prefix}.${dirField}`, own.ok, own.detail,
                '重启 pi-weixin 服务自动修复会话目录属主，或将该目录 chown 给 worker 并 chmod 700', {blocking: true});
            continue;
          }
          let writable = false;
          try { fs.mkdirSync(entry[dirField], {recursive: true}); fs.accessSync(entry[dirField], fs.constants.W_OK); writable = true; } catch { /* stays false */ }
          add(`${prefix}.${dirField}`, writable, entry[dirField], '创建这个目录并确保可写', {blocking: true});
        }
        // Two bots sharing one state directory collide on the cursor and on the lock,
        // so the service would start and then lose messages.
        for (const dirField of ['account_file', 'state_dir']) {
          const key = `${dirField}:${entry[dirField]}`;
          if (seen.has(key)) add(`${prefix}.${dirField}.duplicate`, false, entry[dirField], '两个微信账号不能共用这个路径', {blocking: true});
          seen.add(key);
        }
      });
      continue;
    }
    const fields = ['qq','telegram'].includes(platform) && record?.credentials_file
      ? [['credentials_file', `${platform} 凭据`], ['session_dir', '会话目录']]
      : CREDENTIALS[platform];
    if (!fields) continue;
    add(`${platform}-section`, record && typeof record === 'object',
        record ? '已配置' : `platforms.json 里没有 ${platform} 这一段`,
        `加上 ${platform} 段，字段：${fields.map(([f]) => f).join('、')}`, {blocking: true});
    if (!record || typeof record !== 'object') continue;
    for (const [field, label] of fields) {
      const value = record[field];
      if (!value) {
        add(`${platform}.${field}`, false, '未设置', `填 ${platform}.${field}（${label}）`, {blocking: true});
        continue;
      }
      if (field === 'user_id') {
        add(`${platform}.${field}`, /^\d+$/.test(String(value)), String(value),
            '这是数字用户 ID，不是用户名', {blocking: true});
      } else if (field === 'session_dir' || field === 'state_dir') {
        let ok = false;
        try { fs.mkdirSync(value, {recursive: true}); fs.accessSync(value, fs.constants.W_OK); ok = true; } catch { /* stays false */ }
        add(`${platform}.${field}`, ok, value, '创建这个目录并确保可写', {blocking: true});
      } else if (['qq','telegram'].includes(platform) && field === 'credentials_file') {
        let ok = false;
        try { const v=JSON.parse(fs.readFileSync(value,'utf8')); ok=platform==='qq' ? [v.appid,v.secret,v.owner].every(x=>typeof x==='string' && x.trim()) : typeof v.token==='string' && !!v.token.trim() && Number.isSafeInteger(v.userId) && v.userId>0; } catch {}
        add(`${platform}.${field}`,ok,ok?'凭据文件有效':'凭据文件缺失或无效',`在 Pi 本机终端使用 ${platform==='qq'?'/qq':'/tg'} 设置凭据`,{blocking:true});
      } else {
        // A credential file is a path the operator fills in by hand; never echo
        // its contents, and never accept an empty one.
        let ok = false;
        let detail = value;
        try {
          ok = fs.readFileSync(value, 'utf8').trim().length > 0;
          if (!ok) detail = `${value} 是空的`;
        } catch (error) {
          detail = error.code === 'ENOENT' ? `${value} 不存在` : `读不了 ${value}：${error.message}`;
        }
        add(`${platform}.${field}`, ok, detail,
            `把真实的 ${label} 写进 ${value}，权限 600（这一步需要人来做）`, {blocking: true});
      }
    }
    if (platform==='qq') {
      if (record.user_ids!==undefined) add('qq.user_ids',true,'旧名单不再授权，QQ 仅允许凭据中的管理员');
      if (record.groups!==undefined) {
        const valid=require('./chat-state').validGroups(record.groups);
        add('qq.groups',valid,valid ? '群绑定格式正确' : '群绑定格式错误或群重复',
            '请按 docs/deployment.md 第 3 节核对群和管理员标识');
      }
    } else if (record.user_ids!==undefined) {
      const valid=Array.isArray(record.user_ids) && record.user_ids.every(v=>Number.isSafeInteger(v) && v>0);
      add('telegram.user_ids',valid,valid ? record.user_ids.length+' 个额外用户' : '格式错误',
          'user_ids 必须是正整数列表，例如 [123456789]。字段说明见 docs/deployment.md 第 3 节',{blocking:true});
    }
  }

  // The bridge spawns Pi itself. A launcher that cannot resolve Pi fails only when
  // a user sends the first message, so ask it now with the same discovery the
  // bridge uses.
  if (settings && typeof settings === 'object') {
    let platform = ['telegram', 'qq', 'weixin'].find((p) => settings[p] && settings[p].session_dir) || 'telegram';
    let env = process.env;
    // 微信的目录在账号里，不在平台段上；不拿一个账号的目录就无法把启动器按桥接真实
    // 的跑法试一遍，而那正是这条检查的意义。
    if (settings && settings.weixin && !settings.weixin.session_dir) {
      try {
        const [first] = readAccounts(settings.weixin);
        if (first) { platform = 'weixin'; env = {...process.env, PI_SESSION_DIR: first.session_dir}; }
      } catch { /* reported by the weixin checks above */ }
    }
    let launchOk = false;
    let launchDetail = '';
    try {
      const out = execFileSync(process.execPath, [path.join(ROOT, 'pi-launch.js'), '--describe', platform],
          {encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'], env});
      const spec = JSON.parse(out);
      launchOk = typeof spec.executable === 'string' && spec.executable.length > 0;
      launchDetail = launchOk ? `${platform}: ${spec.executable}` : `${platform}: 没解析出可执行文件`;
    } catch (error) {
      const stderr = String(error.stderr || '').trim().split('\n')[0];
      launchDetail = `${platform}: ${stderr || error.message}`;
    }
    add('pi-launch', launchOk, launchDetail,
        '确保 pi 在 PATH 或 <agent 目录>/bin 里，或在 pi-defaults.json 写 node 与 cli', {blocking: true});
  }

  const stateDir = config.stateDir;
  let stateOk = false;
  try { fs.mkdirSync(stateDir, {recursive: true}); fs.accessSync(stateDir, fs.constants.W_OK); stateOk = true; } catch { /* stays false */ }
  add('state-dir', stateOk, stateDir, '创建这个目录并确保可写，或用 PI_BRIDGE_STATE_DIR 指定', {blocking: true});

  return items;
}

// The machine-readable shape an agent consumes. Kept small on purpose: a caller
// needs to know whether to continue, what is wrong, and what to do about it.
//
// `ok` means "no failure at all", not "no blocking failure": reporting ready
// while a credential is missing is how an agent ends up telling the operator the
// setup is done when the first message will bounce. `blocking` separates the two
// so a caller that only cares about starting the process can still check it.
function report(options = {}) {
  const items = diagnose(options);
  const failed = items.filter((item) => !item.ok);
  const blocking = items.filter((item) => item.blocking);
  return {
    ok: failed.length === 0,
    blocking_ok: blocking.every((item) => item.ok),
    failed: failed.map((item) => item.id),
    blocking: blocking.filter((item) => !item.ok).map((item) => item.id),
    items,
    // Which failures a person has to resolve themselves. An agent that keeps
    // retrying a credential lookup wastes the operator's time.
    needs_human: failed.filter((item) => item.id.includes('token') || item.id.includes('secret')
      || item.id.includes('appid') || item.id.includes('openid') || item.id === 'telegram.user_id').map((item) => item.id),
  };
}

function render(items) {
  const lines = [];
  for (const item of items) {
    if (item.ok) lines.push(`ok    ${item.id}  ${item.detail}`);
    else lines.push(`FAIL  ${item.id}  ${item.detail}${item.fix ? ` — ${item.fix}` : ''}`);
  }
  const failed = items.filter((item) => !item.ok).length;
  lines.push(`\n${items.length - failed} ok, ${failed} failed.`);
  return lines.join('\n');
}

module.exports = {diagnose, report, render, ROOT};
