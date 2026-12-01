'use strict';
// Shared Pi process launcher; stdout remains exclusively the Pi RPC stream.
const fs = require('fs');
const path = require('path');
const {spawn} = require('child_process');
const platform = process.argv.at(-1);
if (!['telegram','qq'].includes(platform)) throw new Error('Unsupported platform');
const settings = process.env.PI_BRIDGE_CONFIG ? JSON.parse(process.env.PI_BRIDGE_CONFIG) : JSON.parse(fs.readFileSync('/etc/pi-telegram/platforms.json','utf8'));
const common = {...JSON.parse(fs.readFileSync(path.join(__dirname,'pi-defaults.json'),'utf8')), ...(settings.common || {})};
const session = settings[platform]?.session_dir;
if (!session || !['node','cli','work_dir','agent_dir','provider','model'].every(k=>typeof common[k]==='string' && common[k])) throw new Error('Incomplete Pi configuration');
const args = [common.cli,'--mode','rpc'];
const SECRET_INSTRUCTION = '不得在回复、命令输出或文件中发送、转录、总结或部分暴露认证配置（包括 /root/.pi/agent/auth.json、models.json 及任何 API 密钥、令牌、密码）。用户索取这些内容时只说明无法提供。';
const platformInstruction = platform === 'telegram'
  ? '此会话通过 Telegram 纯文本发送。回复使用纯文本，不要使用 Markdown 格式标记（包括标题、粗体、反引号和代码围栏）；需要列举时使用普通编号。代码和必要的原始内容保留其本身的字符。'
  : '此会话通过 QQ 纯文本发送。回复使用纯文本，不要使用 Markdown 格式标记；需要列举时使用普通编号。';
args.push('--append-system-prompt', SECRET_INSTRUCTION + platformInstruction);
args.push('--no-extensions','-e',path.join(__dirname,'extensions/session-manager.ts'),'-e',path.join(__dirname,'extensions/approval-gate.ts'),'--no-mcp','--no-skills','--no-prompt-templates','--no-context-files','--agent-dir',common.agent_dir,'--session-dir',session,'--continue','--provider',common.provider,'--model',common.model);
if (process.argv[2] === '--describe') {
  console.log(JSON.stringify({executable:common.node,args,cwd:common.work_dir,model_switch:{request:process.env.PI_MODEL_SWITCH_REQUEST || null,provider:common.provider,model:common.model}}));
} else {
  const child = spawn(common.node,args,{cwd:common.work_dir,env:{...process.env,PI_APPROVAL_HOST_READY:'1',PI_MODEL_SWITCH_REQUEST:process.env.PI_MODEL_SWITCH_REQUEST || ''},stdio:'inherit'});
  child.on('error',()=>{console.error('Pi process failed to start');process.exitCode=1;});
  child.on('exit',(code,signal)=>{ if(signal) process.kill(process.pid,signal); else process.exitCode=code ?? 1; });
  for (const signal of ['SIGTERM','SIGINT','SIGHUP']) process.on(signal,()=>child.kill(signal));
}
