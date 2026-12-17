'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {terminalAllowed}=require('../lib/credentials');
test('secret input masks typed characters and handles backspace and confirmation',()=>{
 const {secretInput}=require('../lib/secret-input'); let result;
 const component=secretInput({requestRender(){}},{fg:(_style,text)=>text},{matches:(data,key)=>data===(key==='tui.select.confirm'?'ENTER':'ESC')},v=>{result=v;},'Token');
 assert.match(component.render()[2],/^│▏输入或粘贴/);
 component.handleInput('ENTER'); assert.match(component.render()[4],/请先输入/);
 component.handleInput('\x1b[200~abc\n\x1b[201~'); assert.match(component.render()[2],/^│\*{3}▏/);
 assert.ok(!component.render().join('').includes('abc'));
 component.handleInput('\x7f'); assert.match(component.render()[2],/^│\*{2}▏/);
 component.handleInput('\x1b[200~x\ny\x1b[201~'); assert.match(component.render()[4],/单行/);
 assert.equal(component.render(4)[2],'│*▏│');
 component.handleInput('ENTER'); assert.equal(result,'ab');
});
test('credential commands require a local interactive TUI, not RPC or piped input',()=>{
 assert.equal(terminalAllowed({mode:'tui',stdinTTY:true,stdoutTTY:true,bridge:false}),true);
 for(const opts of [{mode:'rpc',stdinTTY:true,stdoutTTY:true,bridge:false},{mode:'tui',stdinTTY:false,stdoutTTY:true,bridge:false},{mode:'tui',stdinTTY:true,stdoutTTY:false,bridge:false},{mode:'tui',stdinTTY:true,stdoutTTY:true,bridge:true}]) assert.equal(terminalAllowed(opts),false);
});
