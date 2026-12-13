'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {profileFor,portsFor}=require('../release-smoke-policy');
const {outsideWriteDenied}=require('../release-smoke-native-controls');
// #138 Q2 re-pin: the cfprefsd comment now states the measured mechanism. Comment-only: putting the old comment back
// gives the exact v5 bytes, and from them the historic v4 / generic-write bytes, so no rule changed.
const OLD_COMMENT='; Client file denial does NOT contain out-of-process preference writes. Block the broker.\n; Both service variants are used on macOS; fail hard instead of silently delegating.\n';
const NEW_COMMENT='; Client preferences: the broker is denied (both service names are used on macOS). CFPreferences tests this rule\n; without triggering it and writes the plist in-process ("direct mode"): the real-home deny above and the write\n; confinement below refuse that write. The kill acts only on a direct lookup of these names.\n';
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
// S-871 P12 (2026-11-26) v7: the packaged core always binds $TMPDIR/sas-core/<engine port>.sock; v6 denied it ('cannot
// serve: bind ...: Operation not permitted'). v7 admits exactly that one path for inbound/bind. Removing it gives v6 bytes.
const CORE_SOCKET_RULE='\n  (local unix-socket (path-literal "/private/tmp/run/tmp/sas-core/21850.sock"))';
const V7_COMMENT='remote IP, DNS, other Unix network sockets,', V6_COMMENT='remote IP, DNS, Unix network sockets,';
for(const [control,v7Hash,newHash,v5Hash,oldHash] of [[undefined,'adf734466197e59efa3ae9f57bd38ac49e970ce22abf1e59c59afd3600ccd9f5','98ec19536c08097c947d3d057f8afda46b818583c66b7ea3c599c320459f852c','4c042b31801a4119e154b9f55e340cff26204deef5a217cc515a6b436dce2418','12fa527beee07e8ff3dc2671886821671fc50a092b2c7e091408b847bbefd3f5'],['/private/tmp/control','23cfee6b1ce8b91f43ec9811ced2f4cc72921c265d2e8bf122f59bc0d421a66d','4389cbd9b206f40548edbaf0b725e45831b8d5c4b1ae671924169dc3732b0618','9369af0711ffdcf27ba2c75a6dfd6788b54669f85b43a187178e2c84d9470436','31af5af91585666b4e97abe408b4637fa3ddea017d86b83a9c0c71089d7c55f6']]){
 test(`v7 is v6 plus only the core socket rule; v6 is v5 with only the cfprefsd comment rewritten, then exact v4 and historic generic-write bytes, control=${!!control}`,()=>{
  const v7=profileFor({runtime:'/private/tmp/run',realHome:'/Users/test',control,ports:portsFor(21843)});
  assert.equal(sha(v7),v7Hash);
  assert.equal(v7.split(CORE_SOCKET_RULE).length,2);
  const v6=v7.replace(CORE_SOCKET_RULE,'').replace(V7_COMMENT,V6_COMMENT);
  assert.equal(sha(v6),newHash,'v7 = v6 + exactly the core control socket rule (and its comment word)');
  assert.equal(v6.split(NEW_COMMENT).length,2);
  const p=v6.replace(NEW_COMMENT,OLD_COMMENT);
  assert.equal(sha(p),v5Hash);
  assert.equal(p.split('\n').filter(l=>!l.startsWith(';')).join('\n'),v6.split('\n').filter(l=>!l.startsWith(';')).join('\n'),'rules byte-identical');
  const marker=' (literal "/dev/null"))))\n; Seatbelt';assert.ok(p.includes(marker));
  const v4=p.replace('\n )\n; Client', '\n  (with send-signal SIGKILL))\n; Client');
  const restored=v4.replace(marker,' (literal "/dev/null"))) (with send-signal SIGKILL))\n; Seatbelt');
  assert.equal(sha(restored),oldHash);
  assert.equal((p.match(/with send-signal SIGKILL/g)||[]).length,1);
 });
}
test('outside write requires exact EPERM message, exit1, no signal/error, initially and finally absent path',()=>{
 const target='/private/tmp/owned/scoped_dir.fixture';
 const good={status:1,signal:null,stderr:`mkdir: ${target}: Operation not permitted\n`};
 assert.equal(outsideWriteDenied(good,target,false,false),true);
 for(const patch of [{status:2},{status:0},{signal:'SIGKILL'},{error:new Error('timeout')},{stderr:'Operation not permitted'},{stderr:`mkdir: /other: Operation not permitted`},{stderr:`mkdir: ${target}: Permission denied`},{stderr:`mkdir: ${target}: No such file or directory`}]){
  assert.equal(outsideWriteDenied({...good,...patch},target,false,false),false);
 }
 assert.equal(outsideWriteDenied(good,target,true,false),false);
 assert.equal(outsideWriteDenied(good,target,false,true),false);
});
