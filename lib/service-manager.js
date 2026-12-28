'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const execFileAsync=promisify(execFile);
const {workerOf,prepareSessionDir,prepareUploadDir}=require('./worker-dirs');
// 部署时可把 Node 单独复制给服务。路径不同只接受内容完全相同的普通文件。
async function sameInterpreter(actual, expected) {
 if(!actual || !expected) return false;
 if(actual===expected) return true;
 try {
  if(![actual,expected].every(file=>path.isAbsolute(file) && fs.statSync(file).isFile())) return false;
  await execFileAsync('/usr/bin/cmp',['-s','--',actual,expected],{timeout:10000});
  return true;
 } catch { return false; }
}
async function serviceCommand(unit) {
 const object='/org/freedesktop/systemd1/unit/'+unit.replace(/[^A-Za-z0-9]/g,c=>'_'+c.charCodeAt(0).toString(16));
 const {stdout}=await execFileAsync('/usr/bin/busctl',['--system','--json=short','get-property','org.freedesktop.systemd1',object,'org.freedesktop.systemd1.Service','ExecStart'],{timeout:10000});
 return JSON.parse(stdout).data;
}
function createManager({inspect=serviceCommand,unitDir='/etc/systemd/system',root,node,python,config,agentDir,stateDir,exec=async args=>(await execFileAsync('/usr/bin/systemctl',args,{timeout:30000})).stdout,checkExisting=true}) {
 const names={telegram:'pi-telegram',qq:'pi-qq',weixin:'pi-weixin'};
 const quote=value=>'"'+String(value).replace(/[%\\"\n\r]/g,c=>({'%':'%%','\\':'\\\\','"':'\\"','\n':'\\n','\r':'\\r'}[c]))+'"';
 return {async control(platform,action) {
  const name=names[platform]; if(!name || !['start','stop','apply'].includes(action)) throw Error('不支持的服务操作');
  const unit=name+'.service', file=path.join(unitDir,unit);
  let exists=fs.existsSync(file);
  if(!exists && checkExisting) {
   const loaded=String(await exec(['show',unit,'--property=LoadState','--value'])).trim();
   if(loaded!=='not-found') exists=true;
  }
  if(exists && checkExisting) {
   const commands=await inspect(unit);
   const expected=path.join(root,'bridges',platform==='telegram'?'telegram.py':platform+'.js');
   const interpreter=platform==='telegram'?python:node;
   const [executable,argv]=commands[0]||[];
   if(commands.length!==1 || !Array.isArray(argv) || argv.length!==2 || argv[0]!==executable || argv[1]!==expected || !await sameInterpreter(executable,interpreter)) throw Error('已有服务不属于当前插件，请检查服务配置');
  }
  if(action==='stop') {if(!exists) throw Error('服务不存在'); await exec(['disable','--now',unit]);return;}
  if(!exists) {
   const interpreter=platform==='telegram'?python:node, script=path.join(root,'bridges',platform==='telegram'?'telegram.py':platform+'.js');
   if(!path.isAbsolute(root) || /[\r\n\\]/.test(root) || root.trimEnd()!==root) throw Error('无效的服务工作目录');
   const servicePath=['/usr/local/bin','/usr/bin','/bin'];
   if(!servicePath.includes(path.dirname(node))) servicePath.unshift(path.dirname(node));
   const content=`[Unit]\nDescription=Pi chat bridge ${platform}\nAfter=network-online.target\n\n[Service]\nType=simple\nUser=root\nGroup=root\nUMask=0077\nNoNewPrivileges=yes\nPrivateTmp=yes\nWorkingDirectory=${root.replaceAll('%','%%')}\nEnvironment=${quote('PI_PLATFORM_CONFIG='+config)} ${quote('PI_AGENT_DIR='+agentDir)} ${quote('PI_BRIDGE_STATE_DIR='+stateDir)} ${quote('PI_NODE='+node)} ${quote('PATH='+servicePath.join(':'))}\nExecStart=${quote(interpreter)} ${quote(script)}\nRestart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy=multi-user.target\n`;
   fs.writeFileSync(file,content,{flag:'wx',mode:0o644});
   await exec(['daemon-reload']);
  }
  await exec(['enable','--now',unit]);
  if(action==='apply' && exists) await exec(['restart',unit]);
  const active=String(await exec(['is-active',unit])).trim();
  if(active!=='active') throw Error('服务未运行');
 }};
}
function preparePlatform({platform,file,stateDir}) {
 if(!['telegram','qq','weixin'].includes(platform)) throw Error('未知平台');
 fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
 let settings={}; try {settings=JSON.parse(fs.readFileSync(file,'utf8'));} catch(e) {if(e.code!=='ENOENT') throw e;}
 if(!settings || typeof settings!=='object' || Array.isArray(settings)) throw Error('平台配置无效');
 const record=settings[platform] || {}; if(typeof record!=='object' || Array.isArray(record)) throw Error('平台配置无效');
 // WeChat keeps one directory pair per account, so a section that already has
 // `accounts` must not gain a top-level pair nothing reads.
 // `accounts` 写坏时不是这里报错的地方（桥接和 doctor 会点名），所以只认数组。
 const perAccount=platform==='weixin' && Array.isArray(record.accounts);
 if(!perAccount) record.session_dir ||= path.join(stateDir,platform+'-sessions');
 if(platform==='weixin' && !perAccount) record.state_dir ||= path.join(stateDir,'weixin');
 const dirs=perAccount ? record.accounts.flatMap(entry=>[entry?.session_dir,entry?.state_dir]) : [record.session_dir,record.state_dir];
 for(const dir of dirs.filter(Boolean)) fs.mkdirSync(dir,{recursive:true,mode:0o700});
 // session_dir is handed to the low-privilege worker; state_dir stays with the bridge.
 const worker=workerOf(record);
 if(worker) {
  const sharedBase=platform==='weixin' ? path.join(stateDir,'weixin-sessions') : undefined;
  if(perAccount) {
   for(const entry of record.accounts) if(entry?.session_dir) prepareSessionDir(entry.session_dir,{worker,stateDir,sharedBase});
  } else if(record.session_dir) {
   prepareSessionDir(record.session_dir,{worker,stateDir,sharedBase});
  }
 }
 // Inbound attachments must be readable by a worker, including on a fresh install
 // where no bridge has downloaded anything yet.
 const uploadsDir=path.join(process.env.PI_BRIDGE_UPLOADS_DIR || path.join(stateDir,'uploads'),platform);
 prepareUploadDir(uploadsDir,{worker,stateDir});
 settings[platform]=record;
 const tmp=path.join(path.dirname(file),`.platforms-${require('node:crypto').randomBytes(8).toString('hex')}.tmp`);
 fs.writeFileSync(tmp,JSON.stringify(settings,null,2)+'\n',{mode:0o600,flag:'wx'});
 try { fs.renameSync(tmp,file); } catch(e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}
module.exports={createManager,preparePlatform:require('./config-lock').locked(preparePlatform)};
