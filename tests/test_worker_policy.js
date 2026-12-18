'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {isolate} = require('../lib/worker-policy');
const spec = {worker:{uid:23001,gid:23002},bridgeDir:'/bridge',common:{work_dir:'/work',agent_dir:'/agent'},session:'/session',executable:'/usr/bin/node',args:['/opt/pi.js'],childEnv:{PI_PLATFORM:'qq',PI_BRIDGE_CONFIG:'must-not-pass',NODE_OPTIONS:'must-not-pass',PI_PLATFORM_CONFIG:'/private'}};
function fixture(t) {
  t.mock.method(process,'getuid',()=>0);
  t.mock.method(fs,'realpathSync',p=>p);
  t.mock.method(fs,'statSync',()=>({uid:0,mode:0o700}));
  t.mock.method(fs,'lstatSync',()=>({uid:23001,mode:0o700,isDirectory:()=>true}));
}
test('worker must be explicit and non-root, including primary group', t=>{
  fixture(t);
  for (const worker of [undefined,{}, {uid:0,gid:9},{uid:9,gid:0},{uid:9,gid:-1},{uid:'9',gid:9}]) assert.throws(()=>isolate({...spec,worker}));
});
test('worker receives only task settings and drops groups and capabilities', t=>{
  fixture(t);
  const {command,argv,env}=isolate(spec);
  assert.equal(command,'/usr/bin/setpriv');
  assert.deepEqual(argv,['--reuid=23001','--regid=23002','--clear-groups','--no-new-privs','--bounding-set=-all','--inh-caps=-all','--ambient-caps=-all','--','/usr/bin/node','/opt/pi.js']);
  assert.equal(env.PI_PLATFORM,'qq');
  assert.equal(env.PI_AGENT_DIR,'/agent');
  for (const key of ['PI_BRIDGE_CONFIG','PI_PLATFORM_CONFIG','NODE_OPTIONS']) assert.ok(!(key in env));
});
test('reject shared credential or session directories and symlink aliases', t=>{
  fixture(t);
  assert.throws(()=>isolate({...spec,session:'/bridge/credentials'}));
  fs.lstatSync.mock.mockImplementation(()=>({uid:0,mode:0o700,isDirectory:()=>true}));
  assert.throws(()=>isolate(spec));
  fs.lstatSync.mock.mockImplementation(()=>({uid:23001,mode:0o755,isDirectory:()=>true}));
  assert.throws(()=>isolate(spec));
  fs.lstatSync.mock.mockImplementation(()=>({uid:23001,mode:0o700,isDirectory:()=>false}));
  assert.throws(()=>isolate(spec));
});
