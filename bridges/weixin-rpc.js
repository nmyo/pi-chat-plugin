'use strict';
const readline = require('node:readline');
const {idleMs: childIdleMs} = require('../shared/child-lifecycle');
// Every sentence both bridges can send in the same situation has one home; the
// model answers are shared with the Telegram bridge through lib/model-command.js.
const REPLIES = require('../shared/replies.json');
const SEND_FILE_TITLE = 'pi-chat-bridge:send-file';
class WeixinPi {
  constructor({spawn, onSendFile}) { this.spawn=spawn; this.onSendFile=onSendFile; this.proc=null; this.pending=null; this.idleTimer=null; }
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
  start() {
    this.clearIdle();
    const proc=this.spawn(); this.proc=proc;
    readline.createInterface({input:proc.stdout,crlfDelay:Infinity}).on('line', line => {
      let event; try { event=JSON.parse(line); } catch { return; }
      const p=this.pending; if (this.proc!==proc || !p) return;
      if (event.type==='extension_ui_request') {
        if (event.method==='notify') { if (event.message) p.text.push(event.message); return; }
        if (event.method==='confirm' && event.title===SEND_FILE_TITLE) {
          let payload;
          try { payload=JSON.parse(String(event.message||'')); } catch { payload=null; }
          const respond=confirmed=>{
            if (this.proc===proc && proc.stdin.writable) proc.stdin.write(JSON.stringify({type:'extension_ui_response',id:event.id,confirmed:!!confirmed})+'\n');
          };
          if (!payload || typeof payload.path!=='string' || !p.msg || typeof this.onSendFile!=='function') { respond(false); return; }
          Promise.resolve().then(()=>this.onSendFile(payload,p.msg)).then(()=>respond(true),()=>respond(false));
          return;
        }
        if (!['confirm','select','input','editor'].includes(event.method)) return;
        p.text.push(REPLIES.request_not_shown);
        if (proc.stdin.writable) proc.stdin.write(JSON.stringify({type:'extension_ui_response',id:event.id,cancelled:true})+'\n');
        return;
      }
      if (event.type==='response' && event.id==='weixin') {
        // A command is not a turn: its failure says nothing about the child's health,
        // so it is reported to the caller instead of closing the child.
        if (p.raw) { this.finish(event); return; }
        if (!event.success) { this.finish(REPLIES.turn_failed); this.close(); return; }
        if (event.data?.disposition==='handled') this.finish(p.text.join('\n') || REPLIES.empty_answer);
      }
      if (event.type==='message_end' && event.message?.role==='assistant') {
        for (const part of event.message.content||[]) if(part.type==='text') p.text.push(part.text);
        if(event.message.errorMessage) p.errors=true;
      }
      if (event.type==='agent_settled') this.finish(p.text.join('\n') || (p.errors ? REPLIES.model_no_output : REPLIES.empty_answer));
    });
    const died=()=>{
      if(this.proc!==proc) return;
      const reconnect=this.pending && !this.pending.raw;
      this.proc=null;
      this.finish(REPLIES.backend_down);
      if(reconnect) {
        try { this.start(); this.armIdle(); } catch { this.close(); }
      }
    };
    proc.stdin.on('error',()=>{if(this.proc===proc)this.close();});
    proc.on('error',died); proc.on('exit',died);
  }
  finish(text) { if(this.pending){const p=this.pending;this.pending=null;clearTimeout(p.timer);p.resolve(text);} this.armIdle(); }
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
  ask(text, images = [], msg = null) {
    this.clearIdle();
    if(this.pending) return Promise.resolve(REPLIES.busy);
    if(!this.proc) this.start();
    return new Promise(resolve=>{
      const timer=setTimeout(()=>{this.finish(REPLIES.turn_timeout);this.close();},require('../shared/turn-timeout.json').timeout_ms);
      const pending=this.pending={resolve,timer,text:[],errors:false,msg};
      const payload={id:'weixin',type:'prompt',message:text};
      if (Array.isArray(images) && images.length) payload.images=images;
      this.proc.stdin.write(JSON.stringify(payload)+'\n',err=>{
        if(err && this.pending===pending) this.close();
      });
    });
  }
  cancel() {
    if(!this.pending || this.pending.raw) return;
    const proc=this.proc;
    this.proc=null;
    try {
      if(proc.pid) process.kill(-proc.pid,'SIGKILL');
      else proc.kill('SIGKILL');
    } catch { console.error('Weixin task stop failed'); }
    this.finish(null);
  }
  close() { this.clearIdle(); const p=this.proc;this.proc=null;if(p) p.kill('SIGTERM');this.finish(REPLIES.backend_down); }
}
module.exports={WeixinPi, SEND_FILE_TITLE};
