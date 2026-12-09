'use strict';
// Serialize lock recovery using a kernel flock. The separate guard file is never
// unlinked: unlinking a locked inode would permit another process to lock a new one.
const fs=require('node:fs');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
function update(dir,action,pid) {
 const file=path.join(dir,'bridge.lock');
 if(action==='acquire') {
  try {
   const value=fs.readFileSync(file,'utf8');
   if(!/^[1-9]\d*$/.test(value)) throw Error('微信锁内容无效，请人工检查');
   const owner=Number(value);
   if(!Number.isSafeInteger(owner) || owner>2147483647) throw Error('微信锁 PID 无效，请人工检查');
   try {process.kill(owner,0); throw Error('微信桥接可能仍在运行');}
   catch(e) {if(e.code!=='ESRCH') throw e;}
   fs.unlinkSync(file);
  } catch(e) {if(e.code!=='ENOENT') throw e;}
  const fd=fs.openSync(file,'wx',0o600);
  try {fs.writeFileSync(fd,String(pid));} finally {fs.closeSync(fd);}
 } else {
  try {if(fs.readFileSync(file,'utf8')===String(pid)) fs.unlinkSync(file);}
  catch(e) {if(e.code!=='ENOENT') throw e;}
 }
}
function invoke(dir,action) {
 const guard=path.join(dir,'bridge.lock.guard');
 const result=spawnSync('flock',['-x',guard,process.execPath,__filename,action,dir,String(process.pid)],{encoding:'utf8',timeout:10000});
 if(result.error || result.status!==0) throw Error('微信锁不可用，请检查桥接进程、状态目录及 flock');
}
function acquire(dir) {invoke(dir,'acquire');return ()=>invoke(dir,'release');}
if(require.main===module) {try {update(process.argv[3],process.argv[2],Number(process.argv[4]));} catch(e) {console.error(e.message);process.exitCode=1;}}
module.exports={acquire};
