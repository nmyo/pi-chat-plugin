'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {terminalAllowed}=require('../lib/credentials');
test('credential commands require a local interactive TUI, not RPC or piped input',()=>{
 assert.equal(terminalAllowed({mode:'tui',stdinTTY:true,stdoutTTY:true,bridge:false}),true);
 for(const opts of [{mode:'rpc',stdinTTY:true,stdoutTTY:true,bridge:false},{mode:'tui',stdinTTY:false,stdoutTTY:true,bridge:false},{mode:'tui',stdinTTY:true,stdoutTTY:false,bridge:false},{mode:'tui',stdinTTY:true,stdoutTTY:true,bridge:true}]) assert.equal(terminalAllowed(opts),false);
});
