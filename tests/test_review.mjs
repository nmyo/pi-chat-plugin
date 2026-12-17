import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {copyFileSync,renameSync,mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, readdirSync, symlinkSync} from 'node:fs';
import {createServer} from 'node:http';
const root=mkdtempSync(join(tmpdir(),'review-'));
const project=join(root,'project'); mkdirSync(project);
writeFileSync(join(project,'main.js'),'old');
symlinkSync(tmpdir(),join(project,'outside'));
process.env.PI_AGENT_DIR=join(root,'agent');
process.env.PI_CODING_AGENT_DIR=process.env.PI_AGENT_DIR;
mkdirSync(process.env.PI_AGENT_DIR);
process.env.PI_PLATFORM='telegram';
process.env.PI_APPROVAL_HOST_READY='1';
process.env.PI_BRIDGE_ROOT=new URL('..',import.meta.url).pathname;
copyFileSync(join(process.env.PI_BRIDGE_ROOT,'extensions/approval-gate.ts'),join(root,'gate.mts'));
const {default:install}=await import(join(root,'gate.mts'));
function host(config={},name='guest',scope=name) {
  const dir=join(root,name);
  process.env.PI_REVIEW_DIR=dir;
  process.env.PI_REVIEW_RULES_DIR=join(root,'shared',scope);
  process.env.PI_REVIEW_CONFIG=JSON.stringify({project,...config});
  const hooks={},commands={},messages=[],asked=[];
  install({on:(k,f)=>hooks[k]=f,registerCommand:(k,v)=>commands[k]=v});
  const ctx={cwd:project,hasUI:true,ui:{notify:t=>messages.push(t),confirm:async(_,text)=>{asked.push(text);return false;}}};
  const call=(toolName,input)=>hooks.tool_call({toolName,input,toolCallId:'one'},ctx);
  const review=async args=>{await commands.review.handler(args,ctx);return messages.at(-1);};
  return {dir,call,review,hooks,ctx,asked,messages};
}
function begin(h) {h.hooks.before_agent_start({prompt:'检查状态'},h.ctx);}
async function query(h,command='uname -m',isError=false) {
  const result=await h.call('bash',{command});
  if(!result?.block) h.hooks.tool_result({toolCallId:'one',isError});
  return result;
}
async function train(h,groups=[3,2,5],command='uname -m') {
  h.ctx.ui.confirm=async(_,text)=>{h.asked.push(text);return true;};
  for(const n of groups) {
    begin(h);
    // 每次清除任务内复用，单独验证长期学习仍需真实人工批准。
    for(let i=0;i<n;i++) {
      if(i) await h.review('normal');
      assert.equal(await query(h,command),undefined);
    }
  }
}
test('首次审批覆盖同任务不同工具，超过五分钟仍有效，复用不训练长期规则',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const h=host({},'reuse');await train(h,[1]);
  assert.match(h.asked[0],/批准整个任务/);
  t.mock.timers.tick(600000);
  for(let i=0;i<12;i++) assert.equal(await query(h),undefined);
  assert.equal(h.asked.length,1);
  assert.match(await h.review(''),/今日任务内复用 12 次/);
  assert.match(await h.review('log'),/本轮复用/);
  assert.equal(JSON.parse(readFileSync(join(root,'shared','reuse','mode.json'))).learning.arch.approved,1);
  await query(h,'git status',true);
  assert.equal(await query(h,'uname -m; pwd'),undefined);
  assert.equal(await h.call('write',{path:'another.txt',content:'x'}),undefined);
  assert.equal(await h.call('edit',{path:'main.js',oldText:'old',newText:'new'}),undefined);
  assert.ok((await h.call('write',{path:'lib/review.js',content:'x'})).block);
  assert.equal(h.asked.length,1);
  h.hooks.agent_end({},h.ctx);begin(h);await query(h);assert.equal(h.asked.length,2);
  await h.review('off');await query(h);await query(h);assert.equal(h.asked.length,4);
  await h.review('on');await h.review('strict');await query(h);await query(h);assert.equal(h.asked.length,6);
});
test('并发调用共享一次审批，拒绝后本任务不再申请，自动查询不授予权限',async()=>{
  for(const approve of [false,true]) {
    const h=host({},'parallel-'+approve);begin(h);
    assert.equal(await query(h,'pwd'),undefined);
    let finish;
    h.ctx.ui.confirm=(_,text)=>{h.asked.push(text);return new Promise(resolve=>{finish=resolve;});};
    const calls=['git status','git diff'].map((command,i)=>h.hooks.tool_call({toolName:'bash',input:{command},toolCallId:String(i)},h.ctx));
    assert.equal(h.asked.length,1);finish(approve);
    for(const result of await Promise.all(calls)) assert.equal(!!result?.block,!approve);
    assert.equal(!!(await query(h,'git log'))?.block,!approve);
    assert.equal(h.asked.length,1);
    await h.review('lock');assert.ok((await query(h,'pwd')).block);
  }
});
test('审批中锁定再解锁、换任务或晚到的成功结果均不继承授权',async()=>{
  const h=host({},'stale');begin(h);
  h.ctx.ui.confirm=async()=>{await h.review('lock');await h.review('unlock');return true;};
  assert.ok((await query(h)).block);
  h.ctx.ui.confirm=async()=>{begin(h);return true;};assert.ok((await query(h)).block);
  h.ctx.ui.confirm=async()=>true;await h.call('bash',{command:'uname -m'});
  await h.review('off');await h.review('on');h.hooks.tool_result({toolCallId:'one',isError:false});
  h.ctx.ui.confirm=async()=>false;assert.ok((await query(h)).block);
});
test('跨账号共享长期学习，临时授权和审计仍独立，拒绝后立即全局暂停',async()=>{
  const a=host({},'wx-a','all'),b=host({},'qq-b','all'),c=host({},'tg-c','all');
  await train(a,[3]);begin(b);assert.match(await b.review(''),/候选 1/);
  await train(b,[2]);await train(a,[5]);begin(c);
  assert.equal(await query(c),undefined);assert.equal(c.asked.length,0);
  assert.match(await c.review(''),/今日操作 1 次/);
  await c.review('off');assert.ok((await query(c)).block);
  begin(a);a.ctx.ui.confirm=async()=>false;assert.ok((await query(a)).block);
  assert.match(await b.review(''),/暂停 1/);
  assert.doesNotMatch(readFileSync(join(root,'shared','all','mode.json'),'utf8'),/uname|wx-a|qq-b|tg-c/);
});
test('学习只计跨任务的人工成功，重启后共享，收益不含内置规则',async()=>{
  const h=host({},'learn');
  await train(h,[3]);assert.match(await h.review(''),/候选 1/);
  await train(h,[2]);assert.match(await h.review(''),/观察 1/);
  await train(h,[5]);assert.equal(h.asked.length,10);
  const fresh=host({},'learn');begin(fresh);
  assert.equal(await query(fresh),undefined);
  assert.equal(await query(fresh,'date'),undefined);
  assert.equal(fresh.asked.length,0);
  assert.match(await fresh.review(''),/生效 1.*近 7 天少审批 1 次/s);
  const other=host({},'other','learn');begin(other);assert.equal(await query(other),undefined);
  for(const file of readdirSync(h.dir)) assert.doesNotMatch(readFileSync(join(h.dir,file),'utf8'),/uname|检查状态/);
});
test('单任务、组合命令、未知参数和文件修改不能获得自动权限',async()=>{
  const h=host({},'bounds');await train(h,[12]);
  assert.equal(h.asked.length,12);
  for(const command of ['uname -m; pwd','uname -m > log','uname -m extra','git status','rm file']) {
    const n=h.asked.length;await train(h,[3,3,5],command);assert.equal(h.asked.length-n,11);
  }
  await train(h,[1,1]);begin(h);
  h.ctx.ui.confirm=async()=>false;
  assert.ok((await h.call('bash',{command:'uname -m',cwd:'/tmp'})).block);
  assert.ok((await h.call('edit',{path:'main.js',oldText:'old',newText:'new'})).block);
  await h.review('lock');assert.ok((await query(h)).block);
  await h.review('off');assert.ok((await query(h)).block);
  await h.review('on');assert.ok((await query(h)).block);
  assert.match(await h.review(''),/暂停 1/);
});
test('拒绝、三次失败、工作目录变化降级，off 不积累批准',async()=>{
  const h=host({},'bad');await train(h);begin(h);
  for(let i=0;i<3;i++)assert.equal(await query(h,'uname -m',true),undefined);
  begin(h);h.ctx.ui.confirm=async()=>false;assert.ok((await query(h)).block);assert.equal(h.asked.length,10);
  assert.match(await h.review(''),/暂停 1/);
  const b=host({},'moved');await train(b);b.ctx.cwd=root;begin(b);b.ctx.ui.confirm=async()=>false;assert.ok((await query(b)).block);
  const c=host({},'paused');await c.review('off');await train(c);await c.review('on');begin(c);
  c.ctx.ui.confirm=async()=>false;assert.ok((await query(c)).block);
});
test('拒绝一次就暂停，未返回结果不学习，首次失败不当作成功',async()=>{
  const h=host({},'veto');begin(h);assert.ok((await query(h)).block);
  await train(h,[4,4,4]);assert.equal(h.asked.length,13);
  const b=host({},'unconfirmed');await train(b,[3,3,3]);
  begin(b);await b.call('bash',{command:'uname -m'});begin(b);
  await query(b,'uname -m',true);begin(b);await query(b);assert.equal(b.asked.length,12);
  await query(b);assert.equal(b.asked.length,12);
});
test('Pi 专用 bin 遮蔽系统程序或自定义 Shell 前缀时必须转人工',async()=>{
  const cwd=join(root,'shell');mkdirSync(cwd);
  const h=host({},'shadow');h.ctx.cwd=cwd;await train(h);begin(h);
  const bin=join(process.env.PI_AGENT_DIR,'bin');mkdirSync(bin);
  symlinkSync('/usr/bin/true',join(bin,'uname'));
  h.ctx.ui.confirm=async()=>false;assert.ok((await query(h)).block);
  const b=host({},'prefix');b.ctx.cwd=cwd;await train(b,[3,2,5],'free -m');begin(b);
  mkdirSync(join(cwd,'.pi'));
  writeFileSync(join(cwd,'.pi','settings.json'),JSON.stringify({shellCommandPrefix:'echo checking'}));
  b.ctx.ui.confirm=async()=>false;assert.ok((await query(b,'free -m')).block);
});
test('闲置 30 天失效、持续使用 90 天重新评估',async t=>{
  const command='nproc --all';
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const h=host({},'aging'),b=host({},'renew');await train(h,[3,2,5],command);await train(b,[3,2,5],command);
  for(let i=0;i<5;i++) {
    t.mock.timers.tick(18*86400000);begin(b);await query(b,command);
    if(i===1) {begin(h);await query(h,command);assert.equal(h.asked.length,11);}
  }
  assert.equal(b.asked.length,11);
});
test('常用开关按账号持久化，锁定后可直接切回自动或人工',async()=>{
  const h=host({observe:true},'switch');
  assert.match(await h.review(''),/观察中/);
  assert.match(await h.review('lock'),/已锁定/);
  assert.match(await h.review('help'),/notify/);
  assert.match(await h.review('on'),/已开启/);
  assert.equal(await h.call('bash',{command:'date'}),undefined);
  assert.equal(await host({},'switch').call('bash',{command:'date'}),undefined);
  assert.equal((await h.call('bash',{command:'date; pwd'})).block,true);
  await h.review('lock');
  assert.match(await h.review('off'),/人工审批/);
  assert.equal((await host({observe:false},'switch').call('bash',{command:'date'})).block,true);
  assert.match(await host({},'separate').review(''),/已开启/);
});
test('今日概览只计决策，估算不把拒绝、已自动执行或结果当作节省',async()=>{
  const h=host({observe:true},'today');
  assert.match(await h.review(''),/今日操作 0/);
  h.ctx.ui.confirm=async()=>true;
  await h.call('bash',{command:'date'});
  h.hooks.tool_result({toolCallId:'one',isError:false});
  h.ctx.ui.confirm=async()=>false;
  await h.call('bash',{command:'uptime'});
  await h.call('bash',{command:'pwd'});
  await h.call('read',{path:'.env'});
  const notices=h.messages.length;
  h.hooks.agent_end({},h.ctx);
  assert.equal(h.messages.length,notices);
  const view=await h.review('');
  assert.match(view,/今日操作 4.*建议自动允许 3.*需人工确认 0.*安全阻止 1/s);
  assert.match(view,/预计减少人工审批 50%/);
  assert.match(view,/最近.*L4.*阻止/s);
  assert.doesNotMatch(view,/notify|readonly|[.]env/);
});
test('观察只给建议；未知工具和越界路径不默认放行，凭据不进审批',async()=>{
  const h=host({observe:true});
  assert.equal((await h.call('bash',{command:'date'}))?.block,true);
  assert.match(h.asked[0],/L0.*观察/);
  assert.equal((await h.call('custom',{}))?.block,true);
  assert.equal((await h.call('write',{path:'outside/file.js',content:'test'}))?.block,true);
  assert.equal((await h.call('read',{path:'.env'}))?.block,true);
  assert.equal(h.asked.length,3);
  assert.match(await h.review('denied'),/L4/);
  assert.match(await h.review('log'),/L0.*建议允许.*拒绝/);
  assert.match(await h.review('stats'),/拒绝/);
  assert.doesNotMatch(await h.review('log'),/outside|.env|file.js/);
  assert.equal(statSync(h.dir).mode&0o777,0o700);
  for(const file of readdirSync(h.dir)) assert.equal(statSync(join(h.dir,file)).mode&0o777,0o600);
});
test('标准模式只能放行独立查询，不批准组合命令、删除或已有代码修改',async()=>{
  const h=host({},'normal');
  assert.equal(await h.call('bash',{command:'date'}),undefined);
  assert.equal(await h.call('read',{path:'main.js'}),undefined);
  for(const command of ['date; pwd','date > x','git push','systemctl restart abc','rm file']){
    assert.equal((await h.call('bash',{command})).block,true);
    assert.match(h.asked.at(-1),/L3/);
  }
  assert.equal((await h.call('edit',{path:'main.js',oldText:'old',newText:'new'})).block,true);
  assert.match(h.asked.at(-1),/L2.*人工/);
});
test('锁定按账号持久化；不能用临时开发授权跳过锁定和只读',async()=>{
  const h=host({},'one'); await h.review('readonly'); await h.review('lock');
  const again=host({},'one'); await again.review('dev 30m');
  assert.equal((await again.call('bash',{command:'pwd'})).block,true);
  assert.equal(await host({},'two').call('bash',{command:'pwd'}),undefined);
  await again.review('unlock');
  assert.equal((await again.call('write',{path:'new.js',content:'abc'})).block,true);
  assert.equal(again.asked.length,0);
  assert.match(await again.review(''),/readonly/);
});
test('审批过程中目标被替换或新文件已出现须重新确认',async()=>{
  const h=host({},'changed');
  for(const path of ['changed.txt','new.txt']) {
    if(path==='changed.txt') writeFileSync(join(project,path),'original');
    h.ctx.ui.confirm=async()=>{
      writeFileSync(join(project,'replacement'),'other');
      renameSync(join(project,'replacement'),join(project,path));
      return true;
    };
    assert.match((await h.call('write',{path,content:'draft'}))?.reason||'',/目标已变化/);
  }
});
test('敏感目录搜索和直接修改审查策略不进入人工审批',async()=>{
  const h=host({},'protected');
  await h.call('grep',{path:'.ssh',pattern:'test'});
  await h.call('write',{path:'lib/review-learning.js',content:'change'});
  await h.call('edit',{path:'lib/review.js',oldText:'old',newText:'new'});
  assert.equal(h.asked.length,0);
});
test('独立审查异常走人工，人工批准与执行结果分别审计',async t=>{
  const server=createServer((req,res)=>res.end('invalid'));
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  const h=host({observe:false,reviewer:{port:server.address().port,model:'local'}},'offline');
  h.hooks.before_agent_start({prompt:'修改代码'});
  h.ctx.ui.confirm=async(_,text)=>{h.asked.push(text);return true;};
  assert.equal(await h.call('edit',{path:'main.js',oldText:'old',newText:'new'}),undefined);
  assert.match(h.asked[0],/不可用，转人工/);
  h.hooks.tool_result({toolCallId:'one',isError:false});
  assert.match(await h.review('stats'),/人工批准 1.*执行成功 1/);
});
test('独立审查仅收到 L2，观察期不按模型建议自动执行，审计不存正文',async t=>{
  const requests=[];
  const server=createServer(async(req,res)=>{
    let body='';for await(const c of req)body+=c;requests.push(body);
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({decision:'allow',risk:'L2',matches_intent:true,reversible:true})}}]}));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  const h=host({observe:true,reviewer:{port:server.address().port,model:'local'}},'ai');
  await h.review('notify verbose');
  await h.hooks.before_agent_start({prompt:'修复代码'},h.ctx);
  await h.call('bash',{command:'git push'});
  const result=await h.call('edit',{path:'main.js',oldText:'old',newText:'marker_xyz'});
  assert.ok(result.block);assert.match(h.asked.at(-1),/AI 建议允许/);
  assert.equal(requests.length,1);assert.match(requests[0],/修复代码/);
  await h.hooks.agent_end({},h.ctx);
  assert.match(h.messages.at(-1),/审查/);
  for(const file of readdirSync(h.dir))assert.doesNotMatch(readFileSync(join(h.dir,file),'utf8'),/marker_xyz|修复代码/);
});
