'use strict';
// Shared Pi process launcher; stdout remains exclusively the Pi RPC stream.
const fs = require('fs');
const path = require('path');
const {spawn} = require('child_process');
const platform = process.argv.at(-1);
if (!['telegram','qq','weixin'].includes(platform)) throw new Error('Unsupported platform');
const {config, readSettings} = require('./lib/config');
const settings = readSettings();
const defaultsFile = process.env.PI_DEFAULTS_FILE || path.join(__dirname, 'pi-defaults.json');
const overrides = fs.existsSync(defaultsFile) ? JSON.parse(fs.readFileSync(defaultsFile,'utf8')) : {};
const piOnPath = () => (process.env.PATH || '').split(path.delimiter).filter(Boolean).map(dir=>path.resolve(dir,'pi'));
// Services run with systemd's PATH, which does not include the shell profile that
// puts Pi's launcher on PATH, so the agent directory is checked as well.
const findPi = () => [...piOnPath(), path.join(config.agentDir,'bin','pi')].find(file=>{try {fs.accessSync(file,fs.constants.X_OK); return fs.statSync(file).isFile();} catch {return false;}});
const common = {node:config.node, cli:findPi(), work_dir:require('os').homedir(), agent_dir:config.agentDir, ...overrides, ...(settings.common || {})};
if (settings[platform]?.worker) {
  const worker = settings[platform].worker;
  common.work_dir = worker.work_dir;
  common.agent_dir = worker.agent_dir;
}
const directPi = !overrides.cli && !settings.common?.cli;
// A bridge may know a directory platforms.json does not: WeChat runs one account per
// scanned bot in one process, so the platform entry has no single session directory
// and the bridge passes the account's own one in. Nothing else sets this.
const baseSession = (platform==='weixin' && process.env.PI_SESSION_DIR) || settings[platform]?.session_dir;
// Scope sessions even for one user: a replacement owner must not resume prior history.
// Only a plain token is accepted, so this cannot address a directory outside it:
// Telegram ids are numeric, QQ openids and WeChat ids are not, and llm-visible
// digests are only used when the id needs one (see lib/chat-state.js::chatToken).
const describe = process.argv[2] === '--describe';
const chatUser = process.env.PI_CHAT_USER;
// Diagnostics can inspect the configured base. Never run --continue there.
if (!(describe && chatUser === undefined) && !/^[A-Za-z0-9_-]{1,64}$/.test(chatUser || '')) {
  console.error('缺少或无效的会话用户标识，拒绝使用共享会话目录。'); process.exit(1);
}
const qqGroup = platform==='qq' && process.env.PI_QQ_GROUP==='1';
const session = qqGroup
  ? chatUser && baseSession && path.join(baseSession,'.groups',chatUser)
  : chatUser && baseSession ? path.join(baseSession, chatUser) : baseSession;
if (!common.cli) {console.error(`找不到 Pi：PATH 和 ${config.agentDir}/bin 里都没有可执行文件，请先安装 Pi。`); process.exit(1);}
if (!session || !['node','cli','work_dir','agent_dir'].every(k=>typeof common[k]==='string' && common[k])) {console.error('Pi 启动配置不完整，请检查平台会话目录和可选覆盖配置。'); process.exit(1);}
// Explicit bridge configuration wins over the built-in defaults.
const configuredEndpoints = (() => { try { return JSON.parse(process.env.PI_MODEL_ENDPOINTS || '{}'); } catch { return {}; } })();
const modelEndpoints = Object.fromEntries(Object.entries(common.models || {}).filter(([, p]) => p?.baseUrl).map(([id, p]) => [id, p.baseUrl]));
const executable = directPi ? common.cli : common.node;
const args = directPi ? ['--mode','rpc'] : [common.cli,'--mode','rpc'];
// Both bridges share one model record: Pi writes it on every switch and this
// launcher reads it on every start, so a switch made either side is visible to the
// other. The file holds no credentials; a missing or unreadable record falls back
// to the configured default.
const modelStateFile = config.modelStateFile;
// Memories outlive sessions and /new; the extension reads and writes this one file
// and injects its contents on every turn.
const selectedModel = (() => {
  try {
    const state = JSON.parse(fs.readFileSync(modelStateFile, 'utf8'));
    const provider = state?.provider, model = state?.model;
    const known = !common.provider || provider === common.provider || (common.models && Object.hasOwn(common.models, provider));
    // Only a record that names a provider and model can drive a launch.
    if (typeof provider !== 'string' || typeof model !== 'string' || !provider || !model || !known) return undefined;
    return {provider, model};
  } catch { return undefined; }
})();
// Explicit startup selection avoids RPC set_model changing Pi's global defaults.
const groupModel = qqGroup && process.env.PI_QQ_GROUP_MODEL ? JSON.parse(process.env.PI_QQ_GROUP_MODEL) : null;
if (groupModel && !require('./lib/chat-state').validGroupModel(groupModel)) {
  console.error('群模型设置无效，请管理员私聊检查 /groupmodel。'); process.exit(1);
}
const activeProvider = groupModel?.provider ?? selectedModel?.provider ?? common.provider;
const activeModel = groupModel?.id ?? selectedModel?.model ?? common.model;
const SECRET_INSTRUCTION = `禁止输出 ${config.agentDir} 下 auth.json、models.json、models-store.json 的内容。\n`;
const platformName = {telegram:'Telegram', qq:'QQ', weixin:'微信'}[platform];
// Each bridge is its own channel: replies and scheduled notifications belong to
// the platform the message came from, never the other bridge.
const replyTo = `当前消息来自 ${platformName}，所有回复与定时通知都必须发回 ${platformName}，不要使用另一个平台的接口或凭据。\n`;
const scheduleRule = '用户要求定时提醒时，直接调用内置命令 /schedule（如 /schedule once 1m 内容、/schedule daily 09:30 内容），不要要求用户自己发命令，也不要查找该命令的文档或自行编写脚本。\n';
const timeRule = '禁止推测当前时间或日期；需要时间时必须先执行 date 命令查询，并原样使用查询结果。\n';
// Keep the same conversational style without granting group chats private tools.
const platformInstruction = [
  '你是编码助手。',
  '结合上下文理解追问和补充要求，只在关键信息缺失时追问。不复述问题，不用客套话。',
  '先给结论或结果，简单问题直接回答，复杂问题按需展开，分段说明。',
  '区分事实、推断与未知：未验证的必须标出，不要编造数值、出处或接口行为。',
  '有权限时先执行并核实，再汇报结果和必要证据。不展示内部过程、工具名称或调试输出。',
  '链接、路径和可复制的命令单独成行，少用标题、编号和表情。',
  '纯文本，不用 Markdown。',
].join('\n');
if (qqGroup) {
  // No private memories, host tools, schedules or bridge commands in public replies.
  args.push('--no-tools','--no-extensions','--append-system-prompt','当前是公开的 QQ 群聊，只回答文字问题，无权访问主机或私聊。\n'+platformInstruction);
} else {
  args.push('--append-system-prompt', SECRET_INSTRUCTION + replyTo + scheduleRule + timeRule + platformInstruction);
  for (const extension of require('./package.json').pi.extensions) args.push('-e', path.resolve(__dirname, extension));
}
args.push('--no-mcp','--no-skills','--no-prompt-templates','--no-context-files','--agent-dir',common.agent_dir,'--session-dir',session,'--continue');
if (activeProvider && activeModel) args.push('--provider',activeProvider,'--model',activeModel);
if (describe) {
  console.log(JSON.stringify({executable,args,cwd:common.work_dir,model_switch:{platform,endpoints:{...modelEndpoints,...configuredEndpoints},provider:activeProvider,model:activeModel},model_state:{file:modelStateFile,used:!!selectedModel}}));
} else {
    // The extensions read their locations from the environment, so the published
  // package does not depend on one host layout.
  const childEnv = {
    ...require('./lib/child-env').childEnv(),
    PI_MODEL_ENDPOINTS: JSON.stringify({...modelEndpoints, ...configuredEndpoints}),
    ...(activeProvider && activeModel ? {PI_DEFAULT_PROVIDER: activeProvider, PI_DEFAULT_MODEL: activeModel} : {}),
    PI_PLATFORM: platform,
    PI_MODEL_STATE_FILE: modelStateFile,
    PI_AGENT_DIR: config.agentDir,
    PI_SCHEDULE_DIR: config.scheduleDir,
    PI_BRIDGE_ROOT: __dirname,
    PI_NODE: common.node,
    PI_PYTHON: config.python,
  };
  const {command,argv,env} = require('./lib/worker-policy').isolate({
    worker: settings[platform]?.worker, bridgeDir: config.agentDir, common,
    executable, args, childEnv, session: baseSession,
  });
  const child = spawn(command,argv,{cwd:common.work_dir,env,stdio:'inherit'});
  child.on('error',()=>{console.error('Pi process failed to start');process.exitCode=1;});
  child.on('exit',(code,signal)=>{ if(signal) process.kill(process.pid,signal); else process.exitCode=code ?? 1; });
  for (const signal of ['SIGTERM','SIGINT','SIGHUP']) process.on(signal,()=>child.kill(signal));
}
