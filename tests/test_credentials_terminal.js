'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {terminalAllowed}=require('../lib/credentials');
test('secret input masks typed characters and handles backspace and confirmation',()=>{
 const {secretInput}=require('../lib/secret-input'); let result;
 const component=secretInput({requestRender(){}},{fg:(_style,text)=>text},{matches:(data,key)=>data===(key==='tui.select.confirm'?'ENTER':'ESC')},v=>{result=v;},'Token');
 component.handleInput('abc'); assert.equal(component.render()[1],'***');
 component.handleInput('\x7f'); assert.equal(component.render()[1],'**');
 component.handleInput('ENTER'); assert.equal(result,'ab');
});
test('credential commands require a local interactive TUI, not RPC or piped input',()=>{
 assert.equal(terminalAllowed({mode:'tui',stdinTTY:true,stdoutTTY:true,bridge:false}),true);
 for(const opts of [{mode:'rpc',stdinTTY:true,stdoutTTY:true,bridge:false},{mode:'tui',stdinTTY:false,stdoutTTY:true,bridge:false},{mode:'tui',stdinTTY:true,stdoutTTY:false,bridge:false},{mode:'tui',stdinTTY:true,stdoutTTY:true,bridge:true}]) assert.equal(terminalAllowed(opts),false);
});
