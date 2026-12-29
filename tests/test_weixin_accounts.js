'use strict';
// 微信不是“一个机器人一份名单”。
//
// 一个微信账号对应一个机器人：扫码得到的是那个账号的 token 和 owner，所以加人就是
// 加账号，一个桥接进程里跑几个账号，每个账号自己的会话目录、状态目录、游标和锁。这
// 里测的是这条规则的三处落点：配置怎么读、目录怎么分、一个账号的收消息循环怎么跑。
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {readAccounts, dirsFor, accountName, addAccount, removeAccount} = require('../lib/weixin-accounts.js');
const {poll, readCursor} = require('../bridges/weixin-poll.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-accounts-'));
// 账号文件必须放在 agent 目录的凭据目录里才会被接受，所以这条路径要给在 require
// 桥接之前：`config` 在加载时就读环境变量。
const AGENT = tmp();
const CREDS = path.join(AGENT, 'chat-bridge', 'credentials');
fs.mkdirSync(CREDS, {recursive: true, mode: 0o700});
process.env.PI_AGENT_DIR = AGENT;
process.env.PI_BRIDGE_UPLOADS_DIR = path.join(AGENT, 'uploads');
const credential = (name, body) => {
  const file = path.join(CREDS, name);
  fs.writeFileSync(file, JSON.stringify(body), {mode: 0o600});
  return file;
};
const entry = (dir, name, owner = 'wxid_' + name) => {
  const file = path.join(dir, name + '.json');
  fs.writeFileSync(file, JSON.stringify({token: 't-' + name, owner, baseUrl: 'https://ilinkai.weixin.qq.com'}));
  return {account_file: file, session_dir: path.join(dir, 's-' + name), state_dir: path.join(dir, 'd-' + name)};
};

test('a single account keeps working: the old layout is one bot, not a broken config', () => {
  const dir = tmp();
  const one = entry(dir, 'a');
  const accounts = readAccounts({account_file: one.account_file, session_dir: one.session_dir, state_dir: one.state_dir});
  assert.deepEqual(accounts, [one], 'the trio at the top of the section is the only account');
  assert.deepEqual(readAccounts({accounts: [one]}), [one], 'and the list form reads the same entry');
});

test('weixin.user_ids is refused instead of ignored', () => {
  // 忽略它会让人以为那些人被服务着，而这个机器人只会回答扫码那个账号。
  assert.throws(() => readAccounts({account_file: '/a.json', session_dir: '/s', state_dir: '/d', user_ids: ['wxid_x']}),
                /user_ids 不再使用/);
});

test('an empty or malformed account list is reported with the entry that is wrong', () => {
  assert.throws(() => readAccounts({accounts: []}), /accounts 是空的/);
  assert.throws(() => readAccounts({accounts: 'nope'}), /weixin\.accounts 必须是数组/);
  assert.throws(() => readAccounts({accounts: [{account_file: '/a', session_dir: '/s'}]}), /weixin\.accounts\[0\]\.state_dir/);
  assert.throws(() => readAccounts({accounts: [{account_file: '', session_dir: '/s', state_dir: '/d'}]}), /weixin\.accounts\[0\]\.account_file/);
  assert.throws(() => readAccounts({}), /还没有绑定账号/);
  assert.deepEqual(readAccounts({}, {allowEmpty: true}), [], 'before the first scan there is simply nothing yet');
});

test('every account gets its own two directories, so two cursors cannot mix', () => {
  const a = dirsFor('/var/lib/pi-chat-bridge', '/creds/weixin-1a2b.json');
  const b = dirsFor('/var/lib/pi-chat-bridge', '/creds/weixin-3c4d.json');
  assert.equal(a.session_dir, path.join('/var/lib/pi-chat-bridge', 'weixin-sessions', 'weixin-1a2b'));
  assert.equal(a.state_dir, path.join('/var/lib/pi-chat-bridge', 'weixin', 'weixin-1a2b'));
  assert.notDeepEqual(a, b);
  // 文件名不是纯 token 时用摘要，因为目录名不能带斜杠或空格。
  assert.equal(accountName('/creds/weixin 1.json'), accountName('/creds/weixin 1.json'));
  assert.match(accountName('/creds/weixin 1.json'), /^[A-Za-z0-9_-]{1,64}$/);
});

test('adding the first account uses the configured directories; adding a second makes its own', () => {
  const stateDir = '/state';
  const one = addAccount({session_dir: '/keep/s', state_dir: '/keep/d'}, {file: '/creds/a.json', stateDir});
  assert.deepEqual(one.accounts[0], {account_file: '/creds/a.json', session_dir: '/keep/s', state_dir: '/keep/d'});
  const two = addAccount(one, {file: '/creds/b.json', stateDir});
  assert.equal(two.accounts.length, 2);
  assert.equal(two.accounts[0].session_dir, '/keep/s', 'the existing bot is not moved');
  assert.equal(two.accounts[1].session_dir, path.join('/state', 'weixin-sessions', 'b'));
  const fresh = addAccount({}, {file: '/creds/c.json', stateDir});
  assert.equal(fresh.accounts[0].state_dir, path.join('/state', 'weixin', 'c'), 'a fresh install needs no hand-written paths');
});

test('removing a bot takes the account out and refuses the last one', () => {
  const section = {accounts: [
    {account_file: '/creds/a.json', session_dir: '/sa', state_dir: '/da'},
    {account_file: '/creds/b.json', session_dir: '/sb', state_dir: '/db'},
  ]};
  const result = removeAccount(section, {file: '/creds/b.json'});
  assert.equal(result.removed, true);
  assert.deepEqual(result.accounts.map(x => x.account_file), ['/creds/a.json']);
  assert.equal(removeAccount(section, {file: '/creds/missing.json'}).removed, false);
  assert.throws(() => removeAccount({accounts: [section.accounts[0]]}, {file: '/creds/a.json'}), /最后一个微信账号/);
});

test('one poll loop per account: own cursor file, own messages, one failure does not stop the other', async () => {
  const dir = tmp();
  const a = entry(dir, 'a'), b = entry(dir, 'b');
  const seen = [];
  const abort = new AbortController();
  const batches = {
    [a.account_file]: [{get_updates_buf: 'cursor-a1', msgs: [{from_user_id: 'wxid_a', id: 1}]},
                       {get_updates_buf: 'cursor-a2', msgs: []}],
    [b.account_file]: [{get_updates_buf: 'cursor-b1', msgs: [{from_user_id: 'wxid_b', id: 2}]}],
  };
  const api = {
    async getUpdates(account, cursor, signal) {
      const queue = batches[account.owner === 'wxid_a' ? a.account_file : b.account_file];
      if (!queue.length) { signal.throwIfAborted?.(); abort.abort(); return {get_updates_buf: null, msgs: []}; }
      return queue.shift();
    },
  };
  const loops = [a, b].map(accountEntry => poll({
    account: {owner: JSON.parse(fs.readFileSync(accountEntry.account_file, 'utf8')).owner},
    cursorPath: path.join(accountEntry.state_dir, 'cursor.json'),
    api,
    onMessage: async msg => seen.push([msg.from_user_id, msg.id]),
    abort,
  }));
  await Promise.all(loops);
  assert.deepEqual(seen.sort(), [['wxid_a', 1], ['wxid_b', 2]], 'each bot reads its own stream');
  assert.equal(readCursor(path.join(a.state_dir, 'cursor.json')), 'cursor-a2', 'the cursor is per account, not per process');
  assert.equal(readCursor(path.join(b.state_dir, 'cursor.json')), 'cursor-b1');
});

test('a failing fetch is retried without losing the cursor, and a failing message is contained', async () => {
  const dir = tmp();
  const one = entry(dir, 'a');
  const cursorPath = path.join(one.state_dir, 'cursor.json');
  fs.mkdirSync(one.state_dir, {recursive: true});
  fs.writeFileSync(cursorPath, JSON.stringify({cursor: 'kept'}));
  const abort = new AbortController();
  const logs = [];
  let calls = 0;
  const api = {
    async getUpdates(account, cursor) {
      calls += 1;
      if (calls === 1) throw Error('network');
      assert.equal(cursor, 'kept', 'a failed read does not move the position');
      if (calls === 2) return {msgs: {}, get_updates_buf:'invalid'};
      if (calls === 3) return {msgs: [{from_user_id: 'wxid_a', id: 1}]};
      abort.abort();
      return {msgs: []};
    },
  };
  await poll({account: {owner: 'wxid_a'}, cursorPath, api,
    onMessage: async () => { throw Error('reply failed'); },
    abort, log: message => logs.push(message), sleep: async () => {}});
  assert.ok(logs.includes('接收失败，5 秒后重试'), 'the read failure is reported');
  assert.ok(logs.includes('消息处理或回复失败'), 'the reply failure is reported, without the text');
  assert.equal(readCursor(cursorPath), 'kept');
});

test('two bots open in one process, each with its own lock and its own child', () => {
  // 桥接启动时做的就是这个：按账号读文件、建目录、上锁。它不 spawn 子进程（那是第
  // 一条消息的事），所以这里能在不连任一个微信服务器的前提下验证隔离本身。
  const dir = tmp();
  const a = credential('a.json', {token: 't', owner: 'wxid_a', baseUrl: 'https://ilinkai.weixin.qq.com'});
  const b = credential('b.json', {token: 't', owner: 'wxid_b', baseUrl: 'https://ilinkai.weixin.qq.com'});
  const bad = credential('bad.json', {token: 't', baseUrl: 'https://ilinkai.weixin.qq.com'});
  const {openAccount} = require('../bridges/weixin.js');
  const abort = new AbortController();
  const api = {getUpdates: async () => ({}), sendText: async () => {}, withTyping: async (account, id, token, signal, run) => run()};
  const servers = [
    openAccount({account_file: a, session_dir: path.join(dir, 'sa'), state_dir: path.join(dir, 'da')}, {api, abort}),
    openAccount({account_file: b, session_dir: path.join(dir, 'sb'), state_dir: path.join(dir, 'db')}, {api, abort}),
  ];
  try {
    assert.deepEqual(servers.map(server => server.owner), ['wxid_a', 'wxid_b'], 'each account is opened as itself');
    assert.ok(fs.existsSync(path.join(dir, 'da', 'bridge.lock')), 'the lock is per account, so two bots can run at once');
    assert.ok(fs.existsSync(path.join(dir, 'db', 'bridge.lock')));
    assert.ok(fs.statSync(path.join(dir, 'sa')).isDirectory(), 'the session directory is created before any child starts');
  } finally { for (const server of servers) server.close(); }
  assert.ok(!fs.existsSync(path.join(dir, 'da', 'bridge.lock')), 'closing releases the lock');
  assert.throws(() => openAccount({account_file: bad, session_dir: path.join(dir, 'sx'), state_dir: path.join(dir, 'dx')}, {api, abort}),
                /微信账号文件 .*bad\.json 不完整/, 'a half-written account file stops the service and names itself');
  // 同一个状态目录不能有两台：游标和锁都会打架。
  const s1 = openAccount({account_file: a, session_dir: path.join(dir, 's1'), state_dir: path.join(dir, 'shared')}, {api, abort});
  assert.throws(() => openAccount({account_file: b, session_dir: path.join(dir, 's2'), state_dir: path.join(dir, 'shared')}, {api, abort}),
                /微信锁/);
  s1.close();
});

test('two bound users execute concurrently; only a follow-up from the same user queues', {timeout:5000}, async t => {
  const {openAccount}=require('../bridges/weixin');
  const {PassThrough}=require('node:stream');
  const {EventEmitter}=require('node:events');
  const replies=require('../shared/replies.json');
  const dir=tmp(), abort=new AbortController(), previous=process.env.PI_BRIDGE_CONFIG;
  const entries=['alice','bob'].map(owner=>({
    account_file:credential(owner+'.json',{owner,token:'fake-'+owner,baseUrl:'https://ilinkai.weixin.qq.com'}),
    state_dir:path.join(dir,owner),session_dir:path.join(dir,'sessions'),
  }));
  process.env.PI_BRIDGE_CONFIG=JSON.stringify({weixin:{accounts:entries}});
  t.after(()=>{if(previous===undefined) delete process.env.PI_BRIDGE_CONFIG; else process.env.PI_BRIDGE_CONFIG=previous;});
  const children=new Map(), sent=[], prompts=[], seen=new Set();
  function spawnPi(_node,_argv,{env}) {
    const proc=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),kill(){this.stdout.end();}});
    children.set(path.join(env.PI_SESSION_DIR,env.PI_CHAT_USER),proc);
    proc.stdin.on('data',line=>prompts.push([env.PI_CHAT_USER,JSON.parse(line).message]));
    return proc;
  }
  const api={
    async getUpdates({owner}) {
      if(seen.has(owner)) return new Promise(resolve=>abort.signal.addEventListener('abort',()=>resolve({msgs:[]}),{once:true}));
      seen.add(owner);
      return {msgs:(owner==='alice'?['a1','a2']:['b1']).map(text=>({from_user_id:owner,message_type:1,
        context_token:text,item_list:[{type:1,text_item:{text}}]}))};
    },
    withTyping:(_a,_to,_ctx,_signal,work)=>work(),
    async sendText({owner},to,ctx,text){sent.push([owner,to,ctx,text]);},
  };
  const bots=entries.map((entry,i)=>openAccount(entry,{api,abort,number:i+1,spawnPi}));
  const loops=bots.map(bot=>bot.run());
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  async function finish(owner,text) {
    const proc=children.get(path.join(dir,'sessions',owner));
    proc.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text}]}})+'\n');
    proc.stdout.write(JSON.stringify({type:'agent_settled'})+'\n');
    await tick();
  }
  try {
    await tick();
    assert.equal(children.size,2);
    assert.deepEqual(prompts,[['alice','a1'],['bob','b1']]);
    assert.deepEqual(sent,[['alice','alice','a2',replies.queued]]);
    await finish('bob','B');
    assert.deepEqual(sent[1],['bob','bob','b1','B']);
    await finish('alice','A');
    assert.deepEqual(prompts[2],['alice','a2']);
    await finish('alice','A2');
    assert.deepEqual(sent.slice(2),[['alice','alice','a1','A'],['alice','alice','a2','A2']]);
  } finally {
    abort.abort();
    for(const bot of bots) bot.close();
    await Promise.all(loops);
  }
});

test('bot diagnostics correlate filters and send results without exposing message data', async t => {
  const dir=tmp(), abort=new AbortController();
  const owner='private-owner', token='private-token';
  const file=credential('trace.json',{owner,token,baseUrl:'https://ilinkai.weixin.qq.com'});
  const entry={account_file:file,session_dir:path.join(dir,'sessions'),state_dir:path.join(dir,'state')};
  const previous=process.env.PI_BRIDGE_CONFIG;
  process.env.PI_BRIDGE_CONFIG=JSON.stringify({weixin:{accounts:[entry]}});
  t.after(()=>{ if(previous===undefined) delete process.env.PI_BRIDGE_CONFIG; else process.env.PI_BRIDGE_CONFIG=previous; });
  const lines=[];
  t.mock.method(console,'error',(...args)=>lines.push(args.join(' ')));
  const msg={from_user_id:owner,message_type:1,context_token:'private-context',item_list:[{type:1,text_item:{text:'/privatecommand'}}]};
  const api=await import('../bridges/weixin-api.mjs');
  let sent=0, read=false;
  t.mock.method(globalThis,'fetch',async()=>{
    if(++sent===1) return Response.json({ret:0});
    if(sent===2) return Response.json({ret:0,errcode:-14,errmsg:'private-detail'});
    return new Response('private-body',{status:503});
  });
  const bot=require('../bridges/weixin.js').openAccount(entry,{number:2,abort,api:{...api,getUpdates:async()=>{
    if(read){abort.abort();return {msgs:[]};}
    read=true;
    return {msgs:[{...msg,from_user_id:'private-stranger'},{...msg,context_token:null},{...msg},{...msg},{...msg}]};
  }}});
  try { await bot.run(); } finally { bot.close(); }
  const output=lines.join('\n');
  assert.match(output,/bot=2 msg=1 skip=unauthorized/);
  assert.match(output,/bot=2 msg=2 skip=no_context/);
  assert.match(output,/bot=2 msg=3 received/);
  assert.match(output,/send=accepted/);
  assert.match(output,/send=failed ret=0 errcode=-14/);
  assert.match(output,/send=failed http=503/);
  assert.doesNotMatch(output,/private/);
});

test('the bridge starts every configured bot, and one bad account stops the service', async () => {
  // 整个启动流程最容易错的地方就是“配置里有几个账号时只起来一个”：服务看着是活的，
  // 另一台机器人的消息永远没人读。所以这里走真正的 main，只把网络和信号换掉。
  const dir = tmp();
  const {main} = require('../bridges/weixin.js');
  const a = credential('two-a.json', {token: 't', owner: 'wxid_a', baseUrl: 'https://ilinkai.weixin.qq.com'});
  const b = credential('two-b.json', {token: 't', owner: 'wxid_b', baseUrl: 'https://ilinkai.weixin.qq.com'});
  const section = [a, b].map((file, index) => ({
    account_file: file,
    session_dir: path.join(dir, 'sessions', String(index)),
    state_dir: path.join(dir, 'state', String(index)),
  }));
  process.env.PI_BRIDGE_CONFIG = JSON.stringify({weixin: {accounts: section}});

  const polled = [];
  const abort = new AbortController();
  const api = {
    async getUpdates(account) {
      polled.push(account.owner);
      if (polled.length === 2) abort.abort();
      return {msgs: []};
    },
  };
  const lines = [];
  const log = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try { await main({api, abort}); } finally { console.log = log; }
  assert.deepEqual(polled.sort(), ['wxid_a', 'wxid_b'], 'both bots are polled in one process');
  assert.ok(lines.includes('[weixin] 桥接已启动（2 个账号）'), 'the start line says how many bots are running');
  assert.ok(!fs.existsSync(path.join(dir, 'state', '0', 'bridge.lock')), 'shutdown releases every lock');

  // 第三台的文件坏了：整台服务拒绝启动，而不是让前两台假装一切正常。
  const broken = credential('two-broken.json', {token: 't', baseUrl: 'https://ilinkai.weixin.qq.com'});
  process.env.PI_BRIDGE_CONFIG = JSON.stringify({weixin: {accounts: [...section, {
    account_file: broken, session_dir: path.join(dir, 's3'), state_dir: path.join(dir, 'd3'),
  }]}});
  const calls = [];
  const errors = [];
  const error = console.error, exitCode = process.exitCode;
  const api2 = {async getUpdates(account) { calls.push(account.owner); return {msgs: []}; }};
  console.error = (...args) => errors.push(args.join(' '));
  try { await main({api: api2, abort: new AbortController()}); }
  finally { console.error = error; process.exitCode = exitCode; }
  assert.deepEqual(calls, [], 'nothing is read while one account is unusable');
  assert.match(errors.join('\n'), /two-broken\.json 不完整/);
  assert.ok(!fs.existsSync(path.join(dir, 'state', '0', 'bridge.lock')), 'the account opened first is closed again');
});
