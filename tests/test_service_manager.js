'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createManager}=require('../lib/service-manager');
const {checkVersion,resolveNode}=require('../lib/node-runtime');
test('Node minimum and stable service path across upgrades',async()=>{
 for(const version of ['20.19.0','22.18.9']) assert.throws(()=>checkVersion(version),/22\.19\.0/);
 for(const version of ['22.19.0','22.20.0','26.0.0']) checkVersion(version);
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-runtime-'));
 const current=path.join(dir,'pi-node/current');
 for(const version of ['v1','v2']) {
  const bin=path.join(dir,'pi-node',version,'bin');
  fs.mkdirSync(bin,{recursive:true});
  fs.writeFileSync(path.join(bin,'node'),`#!/bin/sh\necho ${version}\n`,{mode:0o755});
 }
 fs.symlinkSync('v1',current);
 const node=resolveNode({XDG_DATA_HOME:dir,PATH:'/usr/bin'});
 assert.equal(node,current+'/bin/node');
 const manager=createManager({unitDir:dir,root:dir,node,checkExisting:false,exec:async()=> 'active'});
 await manager.control('weixin','start');
 const unit=fs.readFileSync(path.join(dir,'pi-weixin.service'),'utf8');
 assert.ok(unit.includes(`WorkingDirectory=${dir}\n`));
 assert.ok(unit.includes(`ExecStart="${node}"`));
 fs.symlinkSync('v2',current+'.new'); fs.renameSync(current+'.new',current);
 assert.equal(require('node:child_process').execFileSync(node,[],{encoding:'utf8'}).trim(),'v2');
});
test('Telegram uses Python for the bridge and the stable Node path for Pi, then restarts on apply',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-tg-'));
 const root=path.resolve(__dirname,'..'), python='/usr/bin/python3';
 const node=path.join(dir,'pi-node/current/bin/node'), script=path.join(root,'bridges/telegram.py');
 const calls=[];
 const manager=createManager({unitDir:dir,root,node,python,config:path.join(dir,'platforms.json'),agentDir:dir,stateDir:dir,
  inspect:async()=>[[python,[python,script]]],
  exec:async args=>{calls.push(args);return args[0]==='show'?'not-found':'active';}});
 await manager.control('telegram','apply');
 const unit=fs.readFileSync(path.join(dir,'pi-telegram.service'),'utf8');
 assert.ok(unit.includes(`WorkingDirectory=${root}\n`));
 assert.ok(unit.includes(`ExecStart="${python}" "${script}"\n`));
 assert.ok(unit.includes(`"PI_NODE=${node}"`));
 assert.ok(unit.includes(`"PATH=${path.dirname(node)}:`));
 assert.deepEqual(calls.slice(1),[['daemon-reload'],['enable','--now','pi-telegram.service'],['is-active','pi-telegram.service']]);
 calls.length=0;
 await manager.control('telegram','apply');
 assert.deepEqual(calls.slice(-2),[['restart','pi-telegram.service'],['is-active','pi-telegram.service']]);
 await manager.control('telegram','stop');
 assert.deepEqual(calls.at(-1),['disable','--now','pi-telegram.service']);
});
test('service in a spaced path can be refreshed without copying the terminal PATH',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'unit test '));
 const manager=createManager({unitDir:dir,root:dir,inspect:async()=>[['/usr/bin/node',['/usr/bin/node',dir+'/bridges/qq.js']]],node:'/usr/bin/node',config:'/tmp/config',agentDir:'/tmp/agent',stateDir:'/tmp/state',exec:async args=>args[0]==='show'?(args[2].includes('LoadState')?'not-found':'{ path=/usr/bin/node ; argv[]=/usr/bin/node '+dir+'/bridges/qq.js ; }'):'active'});
 await manager.control('qq','start');
 await manager.control('qq','apply');
 assert.match(fs.readFileSync(path.join(dir,'pi-qq.service'),'utf8'),/PATH=\/usr\/local\/bin:\/usr\/bin:\/bin"/);
});
test('initial configuration creates isolated platform directories without replacing existing settings',()=>{
 const {preparePlatform}=require('../lib/service-manager'); const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-config-')); const file=path.join(dir,'etc','platforms.json');
 preparePlatform({platform:'weixin',file,stateDir:path.join(dir,'state')});
 const settings=JSON.parse(fs.readFileSync(file)); assert.ok(fs.statSync(settings.weixin.session_dir).isDirectory()); assert.ok(fs.statSync(settings.weixin.state_dir).isDirectory());
 settings.common={custom:true}; fs.writeFileSync(file,JSON.stringify(settings));
 preparePlatform({platform:'qq',file,stateDir:path.join(dir,'state')}); assert.equal(JSON.parse(fs.readFileSync(file)).common.custom,true);
});
test('refuses to operate an unrelated existing unit',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-existing-')); fs.writeFileSync(path.join(dir,'pi-qq.service'),'unrelated'); const calls=[];
 const manager=createManager({unitDir:dir,root:'/opt/bridge',node:'/usr/bin/node',python:'/usr/bin/python3',config:'/tmp/config',agentDir:'/tmp/agent',stateDir:'/tmp/state',inspect:async()=>[['/usr/bin/unrelated',[]]],exec:async args=>{calls.push(args);return '/usr/bin/unrelated';}});
 await assert.rejects(manager.control('qq','stop')); assert.ok(!calls.some(args=>args[0]==='stop'||args[0]==='disable'));
});
test('applying updated credentials restarts the existing bridge',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-refresh-')); fs.writeFileSync(path.join(dir,'pi-qq.service'),'unit'); const calls=[];
 const manager=createManager({unitDir:dir,root:'/opt/bridge',node:'/usr/bin/node',python:'/usr/bin/python3',config:'/tmp/config',agentDir:'/tmp/agent',stateDir:'/tmp/state',inspect:async()=>[['/usr/bin/node',['/usr/bin/node','/opt/bridge/bridges/qq.js']]],exec:async args=>{calls.push(args);if(args[0]==='show') return '/opt/bridge/bridges/qq.js';if(args[0]==='is-active') return 'active';return '';}});
 await manager.control('qq','apply'); assert.ok(calls.some(args=>args[0]==='restart' && args[1]==='pi-qq.service'));
});
test('微信绑定后自动重启：允许相同的 Node 副本，拒绝不同程序、脚本或额外参数',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-wx-'));
 const node=path.join(dir,'node'), copy=path.join(dir,'service-node');
 fs.writeFileSync(node,'fixture'); fs.copyFileSync(node,copy);
 fs.writeFileSync(path.join(dir,'pi-weixin.service'),'unit');
 const script=path.join(dir,'bridges','weixin.js'), calls=[];
 let argv=[copy,script];
 const manager=createManager({unitDir:dir,root:dir,node,inspect:async()=>[[copy,argv]],
  exec:async args=>{calls.push(args);return 'active';}});
 await manager.control('weixin','apply');
 assert.deepEqual(calls.filter(a=>a[0]==='restart'),[['restart','pi-weixin.service']]);
 calls.length=0;
 for(argv of [[copy,script+'.other'],[copy,script,'extra'],[node,script]]) {
  await assert.rejects(manager.control('weixin','apply'),/不属于当前插件/);
 }
 argv=[copy,script]; fs.writeFileSync(copy,'changed');
 await assert.rejects(manager.control('weixin','apply'),/不属于当前插件/);
 assert.deepEqual(calls,[]);
});
test('first setup creates a service and starts it without replacing existing services',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-units-')); const calls=[];
 const manager=createManager({unitDir:dir,root:'/opt/bridge',node:'/usr/bin/node',python:'/usr/bin/python3',config:'/tmp/platforms.json',agentDir:'/tmp/agent',stateDir:'/tmp/state',checkExisting:false,exec:async (...args)=>{calls.push(args); return args[0][0]==='is-active'?'active':'';}});
 await manager.control('qq','start');
 const unit=fs.readFileSync(path.join(dir,'pi-qq.service'),'utf8');
 assert.match(unit,/bridges\/qq.js/); assert.deepEqual(calls.map(x=>x[0]),[['daemon-reload'],['enable','--now','pi-qq.service'],['is-active','pi-qq.service']]);
 await manager.control('qq','stop'); assert.deepEqual(calls.at(-1)[0],['disable','--now','pi-qq.service']);
});
