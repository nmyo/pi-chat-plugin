'use strict';
const {randomBytes}=require('node:crypto');
const {locked}=require('./config-lock');
const {writeSettings}=require('./credentials');
const {validGroups}=require('./chat-state');
const policy=require('../shared/access.json');

// One ephemeral inbox per gateway. Only the private owner sees decision codes.
function groupInbox({appId,owner,config,inline,readSettings,verify,notify,now=Date.now}) {
  const pending=new Map();
  const recent=[];
  const readonly='当前配置只读，请在服务器修改 PI_BRIDGE_CONFIG 的 qq.groups 并重启。';
  const ours=b=>b.appid===appId && b.owner===owner;
  const describe=({id,code})=>id+'：/bind '+code;
  function prune() {
    const time=now();
    for (const [code,p] of pending) if(p.until<=time) pending.delete(code);
    while(recent.length && recent[0]<=time-policy.window_seconds*1000) recent.shift();
    return time;
  }
  function request(id,section) {
    const time=prune();
    if(recent.length>=policy.burst) return;
    recent.push(time);
    if(inline) return '当前无法在线绑定，请联系管理员在服务器配置。';
    const groups=section.groups===undefined ? [] : section.groups;
    if(!validGroups(groups)) return '群配置有误，请联系管理员检查 qq.groups。';
    const existing=groups.find(b=>b.group_openid===id);
    if(existing) return ours(existing) ? '本群已绑定，@机器人即可提问。' : '群绑定与当前机器人不符，请联系管理员检查。';
    if([...pending.values()].some(p=>p.id===id)) return '群 '+id+' 已申请，请等待管理员私聊确认。';
    if(pending.size>=policy.limit) return '待处理申请已满，请稍后重试。';
    const code=randomBytes(6).toString('hex');
    const entry={id,code,until:time+policy.minutes*60000};
    pending.set(code,entry);
    notify('群申请绑定。请独立核实群标识；绑定后全群可用模型额度。'+policy.minutes+' 分钟内有效。\n'+describe(entry),owner)
      .catch(()=>console.error('[qq] 群申请主动通知失败，请管理员私聊 /groups 查看'));
    return '群 '+id+' 已提交绑定申请。请管理员私聊机器人发送 /groups 确认。';
  }
  function binding(section,id) {
    return validGroups(section.groups) && section.groups.find(b=>ours(b) && b.group_openid===id);
  }
  const change=locked(({config,id,add,model})=>{
    const settings=readSettings();
    if(!verify(settings)) throw Error('identity changed');
    const groups=settings.qq.groups===undefined ? [] : settings.qq.groups;
    if(!validGroups(groups)) throw Error('invalid bindings');
    const index=groups.findIndex(b=>b.group_openid===id);
    if(model!==undefined) {
      const target=binding(settings.qq,id);
      if(!target) return '未找到该群，请用 /groups 核对群标识。';
      if(model) target.model=model;
      else delete target.model;
      if(!validGroups(groups)) throw Error('invalid model');
      writeSettings(config,settings);
      return '群 '+id+' 已设置为'+(model ? model.provider+'/'+model.id : '默认模型')+'，下一条问题生效。';
    }
    if(add) {
      if(index!==-1) return '该群已有绑定，请核对 /groups 和本机配置。';
      groups.push({appid:appId,owner,group_openid:id});
      if(!validGroups(groups)) throw Error('invalid identity');
    } else {
      if(index<0 || !ours(groups[index])) return '未找到该群，请用 /groups 核对群标识。';
      groups.splice(index,1);
    }
    settings.qq.groups=groups;
    writeSettings(config,settings);
    for(const [code,p] of pending) if(p.id===id) pending.delete(code);
    return (add?'已绑定群 ':'已解除群绑定 ')+id+'。';
  });
  function command(text,section) {
    const [name,arg,...extra]=text.split(/\s+/);
    if(!['/bind','/groups','/unbind'].includes(name)) return;
    prune();
    if(extra.length || (name==='/groups' ? arg : !arg)) return '用法：/groups、/bind 审批码、/unbind 群标识。';
    if(name==='/groups') {
      const groups=section.groups===undefined ? [] : section.groups;
      if(!validGroups(groups)) return '请在服务器检查 qq.groups 格式和重复绑定。';
      const ids=groups.filter(ours).map(b=>b.group_openid);
      return ['待审批（请先核实群，绑定后全群可用模型额度）：',pending.size ? [...pending.values()].map(describe).join('\n') : '无',
        '已绑定群：',ids.join('\n') || '无',inline ? readonly : '解绑：/unbind 群标识'].join('\n');
    }
    if(inline) return readonly;
    const add=name==='/bind';
    const id=add ? pending.get(arg)?.id : arg;
    if(!id) return '申请已失效或审批码不正确，请用 /groups 查看。';
    try { return change({config,id,add}); }
    catch { console.error('[qq] 群绑定写入失败，请检查配置、目录锁和写权限'); return '未更改绑定，请检查机器人配置和写入权限后重试。'; }
  }
  function setModel(id,model) {
    if(inline) return readonly;
    try { return change({config,id,model}); }
    catch { console.error('[qq] 群模型写入失败，请检查配置和权限'); return '未切换群模型，请检查配置和写入权限后重试。'; }
  }
  return {request,command,binding,setModel};
}
module.exports={groupInbox};
