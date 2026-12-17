'use strict';
// A closed vocabulary, never inferred command prefixes, globs or shell fragments.
const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const DAY=86400000;
const queries=new Map([
  ['uname -m','arch'],['uname -s','kernel'],['uname -sr','release'],
  ['free -m','memory'],['free -g','memoryGiB'],['uptime -p','uptime'],
  ['nproc --all','cpus'],['df -h /','disk'],['df -i /','inodes'],
]);
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function signature(command,cwd,policy) {
  const name=command.split(' ')[0];
  const env=process.env;
  if(env.BASH_ENV || env.ENV || env.LD_PRELOAD || env.LD_LIBRARY_PATH || env['BASH_FUNC_'+name+'%%']) return;
  const agent=env.PI_CODING_AGENT_DIR || env.PI_AGENT_DIR;
  if(!agent || !path.isAbsolute(agent)) return;
  const shellSettings=[];
  for(const base of [agent,path.join(cwd,'.pi')]) {
    const settings=path.join(base,'settings.json');
    if(!fs.existsSync(settings)) continue;
    const s=fs.lstatSync(settings);
    if(!s.isFile() || s.size>1048576) return;
    const config=JSON.parse(fs.readFileSync(settings,'utf8'));
    if(config.shellCommandPrefix || config.shellPath) return;
    shellSettings.push(settings);
  }
  const directories=[path.join(agent,'bin'),...(env.PATH||'').split(':')];
  if(!directories.every(dir=>path.isAbsolute(dir))) return;
  const file=directories.map(dir=>path.join(dir,name)).find(p=>fs.existsSync(p));
  if(!file || fs.realpathSync(file)!=='/usr/bin/'+name) return;
  const versions=[];
  for(const target of [file,'/bin/bash']) {
    const s=fs.statSync(target,{bigint:true});
    if(!s.isFile() || s.uid!==0n || (s.mode&0o022n)!==0n) return;
    versions.push([s.dev,s.ino,s.ctimeNs,s.size].join(':'));
  }
  const dir=fs.statSync(cwd,{bigint:true});
  return digest([1,command,process.version,process.getuid(),directories,shellSettings,versions,policy,fs.realpathSync(cwd),String(dir.dev),String(dir.ino)]);
}
function phase(r) {
  if(r.paused) return '暂停';
  if(r.approved>=10 && r.tasks.length>=3) return '生效';
  if(r.approved>=5 && r.tasks.length>=2) return '观察';
  return r.approved>=3?'候选':'积累';
}
function createLearning(state,save,policy) {
  function maintain() {
    const now=Date.now();let changed=false;
    for(const id of Object.keys(state)) {
      const r=state[id];
      if(![...queries.values()].includes(id) || !r || !Array.isArray(r.tasks) || r.tasks.length>3 ||
         ![r.created,r.last,r.approved,r.failures,r.denied,r.success,r.errors].every(n=>Number.isSafeInteger(n)&&n>=0) ||
         r.created>r.last || now<r.last || now-r.last>=30*DAY || now-r.created>=90*DAY) {
        delete state[id];changed=true;
      }
    }
    if(changed) save();
  }
  function match(input,cwd) {
    const id=queries.get(input.command);
    if(!id || Object.keys(input).some(k=>!['command','timeout'].includes(k)) ||
        (input.timeout!==undefined && (!Number.isFinite(input.timeout)||input.timeout<=0))) return;
    maintain();
    let key;
    try {key=signature(input.command,cwd,policy);} catch { /* Missing or inaccessible targets never qualify. */ }
    const r=state[id];
    if(r && r.key!==key) {r.paused=true;save();}
    if(!key) return;
    return {id,key,enabled:!!r && phase(r)==='生效',reusable:!r || (!r.paused && r.key===key && r.failures===0)};
  }
  function update(match,task,result,manual) {
    const {id,key}=match,now=Date.now();
    const r=state[id]??={key,created:now,last:now,approved:0,tasks:[],success:0,errors:0,denied:0,failures:0};
    if(r.paused || r.key!==key) return;
    r.last=now;
    if(result==='denied') {r.denied++;r.paused=true;}
    else if(result==='error') {r.errors++;if(++r.failures>=3) r.paused=true;}
    else {
      r.success++;r.failures=0;
      if(manual) {
        r.approved++;
        if(r.tasks.length<3 && !r.tasks.includes(task)) r.tasks.push(task);
      }
    }
    save();
  }
  function summary() {
    maintain();
    const phases=Object.values(state).map(phase);
    return ['生效','观察','候选','暂停'].map(label=>label+' '+phases.filter(p=>p===label).length).join(' · ');
  }
  return {match,update,summary};
}
module.exports={createLearning};
