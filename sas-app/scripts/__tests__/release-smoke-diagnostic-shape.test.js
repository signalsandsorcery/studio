'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const code=fs.readFileSync(path.join(__dirname,'../release-smoke-diagnostic-policy.js'),'utf8');
function diagnostic(source){const context={module:{exports:{}},require:()=>({profileFor:()=>source})};vm.runInNewContext(code,context);return context.module.exports.diagnosticProfile;}
for(const [name,source] of [['start','(version 1)\n; no block'],['terminator','(deny file-read* file-write* (subpath "/owned"))'],['close','(deny file-read* file-write* (subpath "/owned")\n broken\n; next']])test(`historical restoration refuses missing ${name} before slicing`,()=>assert.throws(()=>diagnostic(source)({},'baseline'),/missing/));
test('historical restoration still restores only expected response token',()=>{const source='(deny file-read* file-write*\n (subpath "/owned")\n )\n; next';assert.equal(diagnostic(source)({},'baseline'),source.replace('\n )','\n  (with send-signal SIGKILL))'));});
