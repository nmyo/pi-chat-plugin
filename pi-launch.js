'use strict';
// Shared Pi process launcher; stdout remains exclusively the Pi RPC stream.
const fs = require('fs');
const path = require('path');
const {spawn} = require('child_process');
const platform = process.argv.at(-1);
if (!['telegram','qq'].includes(platform)) throw new Error('Unsupported platform');
const {config, readSettings} = require('./lib/config');
const settings = readSettings();
// A published copy ships pi-defaults.example.json; the installer copies it to
// pi-defaults.json and edits the paths. Reading the example by mistake would hide
// the fact that nothing was configured, so the file is required.
const defaultsFile = process.env.PI_DEFAULTS_FILE || path.join(__dirname, 'pi-defaults.json');
if (!fs.existsSync(defaultsFile)) {
  throw new Error(`Missing ${defaultsFile}. Copy pi-defaults.example.json to pi-defaults.json and set node, cli, work_dir and agent_dir for this host.`);
}
const common = {...JSON.parse(fs.readFileSync(defaultsFile,'utf8')), ...(settings.common || {})};
const session = settings[platform]?.session_dir;
if (!session || !['node','cli','work_dir','agent_dir','provider','model'].every(k=>typeof common[k]==='string' && common[k])) throw new Error('Incomplete Pi configuration');
// Explicit bridge configuration wins over the built-in defaults.
const configuredEndpoints = (() => { try { return JSON.parse(process.env.PI_MODEL_ENDPOINTS || '{}'); } catch { return {}; } })();
const modelEndpoints = Object.fromEntries(Object.entries(common.models || {}).filter(([, p]) => p?.baseUrl).map(([id, p]) => [id, p.baseUrl]));
const args = [common.cli,'--mode','rpc'];
// Both bridges share one model record: Pi writes it on every switch and this
// launcher reads it on every start, so a switch made either side is visible to the
// other. The file holds no credentials; a missing or unreadable record falls back
// to the configured default.
const modelStateFile = config.modelStateFile;
// Memories outlive sessions and /new; the extension reads and writes this one file
// and injects its contents on every turn.
const memoryFile = config.memoryFile;
const selectedModel = (() => {
  try {
    const state = JSON.parse(fs.readFileSync(modelStateFile, 'utf8'));
    const provider = state?.provider, model = state?.model;
    const known = provider === common.provider || (common.models && Object.hasOwn(common.models, provider));
    // Only a record that names a provider and model can drive a launch.
    if (typeof provider !== 'string' || typeof model !== 'string' || !provider || !model || !known) return undefined;
    return {provider, model};
  } catch { return undefined; }
})();
const activeProvider = selectedModel?.provider ?? common.provider;
const activeModel = selectedModel?.model ?? common.model;
const SECRET_INSTRUCTION = `禁止输出 ${config.agentDir} 下 auth.json、models.json、models-store.json 的内容。\n`;
const platformName = platform === 'telegram' ? 'Telegram' : 'QQ';
// Each bridge is its own channel: replies and scheduled notifications belong to
// the platform the message came from, never the other bridge.
const replyTo = `当前消息来自 ${platformName}，所有回复与定时通知都必须发回 ${platformName}，不要使用另一个平台的接口或凭据。\n`;
const scheduleRule = '用户要求定时提醒时，直接调用内置命令 /schedule（如 /schedule once 1m 内容、/schedule daily 09:30 内容），不要要求用户自己发命令，也不要查找该命令的文档或自行编写脚本。\n';
const timeRule = '禁止推测当前时间或日期；需要时间时必须先执行 date 命令查询，并原样使用查询结果。\n';
// The reader is a researcher: they want density and evidence, not prose. Every line
// here is about cutting filler or separating what was checked from what was assumed.
const platformInstruction = [
  '读者是研究人员：要信息密度，不要客套、铺垫和总结段。',
  '先给结论或结果，再给支撑证据；能用数字、路径或一行命令说清就不写句子。',
  '区分事实、推断与未知：未验证的必须标出，不要编造数值、出处或接口行为。',
  '涉及具体值或行为时直接运行命令或读文件，引用实际输出，不要凭记忆回答。',
  '默认 3 句以内；确需展开时分点，每点一句，不复述问题、背景和已知信息。',
  '纯文本，不用 Markdown。',
].join('\n');
args.push('--append-system-prompt', SECRET_INSTRUCTION + replyTo + scheduleRule + timeRule + platformInstruction);
// Built-in extensions stay loaded so settings' defaultTools (for example
// codemode) take effect; the bridge extensions are added on top.
args.push('-e',path.join(__dirname,'extensions/session-manager.ts'),'-e',path.join(__dirname,'extensions/approval-gate.ts'),'--no-mcp','--no-skills','--no-prompt-templates','--no-context-files','--agent-dir',common.agent_dir,'--session-dir',session,'--continue','--provider',activeProvider,'--model',activeModel);
if (process.argv[2] === '--describe') {
  console.log(JSON.stringify({executable:common.node,args,cwd:common.work_dir,model_switch:{request:process.env.PI_MODEL_SWITCH_REQUEST || null,platform,endpoints:{...modelEndpoints,...configuredEndpoints},provider:activeProvider,model:activeModel},model_state:{file:modelStateFile,used:!!selectedModel}}));
} else {
    // The extensions read their locations from the environment, so the published
  // package does not depend on one host layout.
  const childEnv = {
    ...process.env,
    PI_APPROVAL_HOST_READY: '1',
    PI_MODEL_SWITCH_REQUEST: process.env.PI_MODEL_SWITCH_REQUEST || '',
    PI_MODEL_ENDPOINTS: JSON.stringify({...modelEndpoints, ...configuredEndpoints}),
    PI_DEFAULT_PROVIDER: activeProvider,
    PI_DEFAULT_MODEL: activeModel,
    PI_PLATFORM: platform,
    PI_MODEL_STATE_FILE: modelStateFile,
    PI_MEMORY_FILE: memoryFile,
    PI_AGENT_DIR: config.agentDir,
    PI_SCHEDULE_DIR: config.scheduleDir,
    PI_BRIDGE_ROOT: __dirname,
    PI_NODE: common.node,
    PI_PYTHON: config.python,
  };
  const child = spawn(common.node,args,{cwd:common.work_dir,env:childEnv,stdio:'inherit'});
  child.on('error',()=>{console.error('Pi process failed to start');process.exitCode=1;});
  child.on('exit',(code,signal)=>{ if(signal) process.kill(process.pid,signal); else process.exitCode=code ?? 1; });
  for (const signal of ['SIGTERM','SIGINT','SIGHUP']) process.on(signal,()=>child.kill(signal));
}
