'use strict';
const readline = require('node:readline');
const {decision,decisionHint}=require('./weixin-core');
const approval = require('../shared/approval-protocol.json');
const {idleMs: childIdleMs} = require('../shared/child-lifecycle');
// Every sentence both bridges can send in the same situation has one home; the
// model answers are shared with the Telegram bridge through lib/model-command.js.
const REPLIES = require('../shared/replies.json');
class WeixinPi {
  recentDecisions = new Set();
  constructor({spawn, sendApproval}) { this.spawn=spawn; this.sendApproval=sendApproval; this.proc=null; this.pending=null; this.approval=null; this.idleTimer=null; }
  // Between messages the child is only the Pi runtime's memory: nothing in it is
  // needed to answer the next one, because ask() starts a fresh child when this
  // one is gone. Same operation as a reload's discard, on a timer.
  armIdle() {
    this.clearIdle();
    this.idleTimer = setTimeout(() => { this.idleTimer = null; this.idleExit(); }, childIdleMs());
    this.idleTimer.unref();
  }
  clearIdle() { if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; } }
  idleExit() {
    // Forgotten before the kill, so the exit handler does not report a dead backend
    // to a user who is not waiting for anything.
    const proc = this.proc; this.proc = null;
    if (proc && proc.exitCode === null) { try { proc.kill('SIGTERM'); } catch {} }
  }
  respond(id, confirmed) { if (this.proc?.stdin.writable) this.proc.stdin.write(JSON.stringify({type:'extension_ui_response',id,confirmed})+'\n'); }
  decide(text, msg={}) {
    const allowed=decision(text), pending=this.approval;
    if (allowed===undefined || !pending?.sent || Date.now()>=pending.until) return false;
    // A delayed or redelivered message must not answer the next prompt.
    if (msg.create_time_ms!=null && !(Number(msg.create_time_ms)>=pending.sent)) return false;
    if (msg.message_id!=null) {
      const key=String(msg.message_id);
      if (this.recentDecisions.has(key)) return false;
      this.recentDecisions.add(key);
      if (this.recentDecisions.size>64) this.recentDecisions.delete(this.recentDecisions.values().next().value);
    }
    const {id,timer}=pending; clearTimeout(timer); this.approval=null;
    this.notice(allowed ? REPLIES.approval_given : REPLIES.approval_denied);
    this.respond(id,allowed); return true;
  }
  notice(text) {
    Promise.resolve().then(()=>this.sendApproval(text)).catch(()=>console.error('[weixin] 审批通知发送失败，请检查网络'));
  }
  start() {
    this.clearIdle();
    const proc=this.spawn(); this.proc=proc;
    readline.createInterface({input:proc.stdout,crlfDelay:Infinity}).on('line', line => {
      let event; try { event=JSON.parse(line); } catch { return; }
      const p=this.pending; if (this.proc!==proc || !p) return;
      if (event.type==='extension_ui_request') {
        if (event.method==='notify') { if (event.message) p.text.push(event.message); return; }
        if (!approval.interactive_methods.includes(event.method)) return;
        if (event.method!=='confirm' || !String(event.title||'').startsWith(approval.title) || typeof event.message!=='string' || this.approval || event.message.length>approval.max_details.qq) { p.text.push(typeof event.message==='string' && event.message.length>approval.max_details.qq ? REPLIES.approval_too_long : REPLIES.request_not_shown); this.respond(event.id,false); return; }
        const id=event.id;
        const ttl=approval.ttl_seconds*1000;
        const pending=this.approval={id,until:Date.now()+ttl};
        pending.timer=setTimeout(()=>{
          if(this.approval!==pending) return;
          this.approval=null;
          this.notice(REPLIES.approval_timeout);
          this.respond(id,false);
        },ttl);
        Promise.resolve().then(()=>this.sendApproval(approval.label+'\n'+event.message+'\n\n'+decisionHint))
          .then(()=>{pending.sent=Date.now();})
          .catch(()=>{
            if(this.approval!==pending) return;
            console.error('[weixin] 审批提示发送失败，已拒绝，请检查网络');
            clearTimeout(pending.timer); this.approval=null; this.respond(id,false);
          });
      }
      if (event.type==='response' && event.id==='weixin') {
        // A command is not a turn: its failure says nothing about the child's health,
        // so it is reported to the caller instead of closing the child.
        if (p.raw) { this.finish(event); return; }
        if (!event.success) { this.finish(REPLIES.turn_failed.replace('{error}',()=>event.error||REPLIES.unknown_error)); this.close(); return; }
        if (event.data?.disposition==='handled') this.finish(p.text.join('\n') || REPLIES.empty_answer);
      }
      if (event.type==='message_end' && event.message?.role==='assistant') {
        for (const part of event.message.content||[]) if(part.type==='text') p.text.push(part.text);
        if(event.message.errorMessage) p.errors=true;
      }
      if (event.type==='agent_settled') this.finish(p.text.join('\n') || (p.errors ? REPLIES.model_no_output : REPLIES.empty_answer));
    });
    const died=()=>{ if(this.proc===proc){this.proc=null;this.finish(REPLIES.backend_down);} };
    proc.on('error',died); proc.on('exit',died);
  }
  finish(text) { if(this.approval){clearTimeout(this.approval.timer);this.approval=null;} if(this.pending){const p=this.pending;this.pending=null;clearTimeout(p.timer);p.resolve(text);} this.armIdle(); }
  newSession() {
    // Pi's own /new is an interactive-mode command, so over RPC the switch has to be
    // requested from here. The child stays: replacing it would resume the session it
    // was started with, which is the old conversation.
    return this.command({type:'new_session'}).then(event=>{
      if (!event) return REPLIES.new_session_failed.replace('{error}', REPLIES.unknown_error);
      if (!event.success) return REPLIES.new_session_failed.replace('{error}', event.error||REPLIES.unknown_error);
      return event.data?.cancelled ? REPLIES.new_session_cancelled : REPLIES.new_session;
    });
  }
  command(payload) {
    // One non-turn RPC command (/new, /model): the child answers it itself and emits
    // no agent_settled, so the answer event is what ends the wait. `raw` tells the
    // line handler to hand the event back instead of formatting it as a turn.
    // A message that arrives just before the idle timer fires must cancel it: the
    // timer would otherwise stop the child in the middle of this turn.
    this.clearIdle();
    if (this.pending) return Promise.resolve(null);
    if (!this.proc) this.start();
    return new Promise(resolve=>{
      const timer=setTimeout(()=>{ this.finish(null); },60000);
      this.pending={resolve,timer,text:[],errors:false,raw:true};
      this.proc.stdin.write(JSON.stringify({id:'weixin',...payload})+'\n',err=>{if(err)this.finish(null);});
    });
  }
  async modelSnapshot() {
    // Pi owns both answers, so the bridge never keeps a second list that could
    // disagree with it.
    const state = await this.command({type:'get_state'});
    if (!state || !state.success) return null;
    const listed = await this.command({type:'get_available_models'});
    if (!listed || !listed.success) return null;
    return {current: state.data?.model, models: listed.data?.models || []};
  }
  setModel(provider, id) { return this.command({type:'set_model', provider, modelId:id}); }
  ask(text) {
    this.clearIdle();
    if(this.pending) return Promise.resolve(REPLIES.busy);
    if(!this.proc) this.start();
    return new Promise(resolve=>{ const timer=setTimeout(()=>{this.finish(REPLIES.turn_timeout);this.close();},require('../shared/progress.json').timeout_ms); this.pending={resolve,timer,text:[],errors:false}; this.proc.stdin.write(JSON.stringify({id:'weixin',type:'prompt',message:text})+'\n',err=>{if(err){this.finish(REPLIES.backend_down);this.close();}}); });
  }
  close() { this.clearIdle(); if(this.approval){clearTimeout(this.approval.timer);this.respond(this.approval.id,false);this.approval=null;} const p=this.proc;this.proc=null;if(p) p.kill('SIGTERM');this.finish(REPLIES.backend_down); }
}
module.exports={WeixinPi};
