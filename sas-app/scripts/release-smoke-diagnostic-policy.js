'use strict';
// Proposal only. Never called by candidate or fixture launchers.
const {profileFor}=require('./release-smoke-policy');
function diagnosticProfile(options,variant){
 // Historical v4 diagnostic matrix: pin its original semantics after production v5.
 // This explicit restoration is NEVER used by the production launcher/profileFor.
 const production=profileFor(options);
 const startFile=production.indexOf('(deny file-read* file-write*');
 if(startFile<0)throw Error('Protected-file block marker missing');
 const endFile=production.indexOf('\n;',startFile);
 if(endFile<=startFile)throw Error('Protected-file block terminator missing');
 const fileBlock=production.slice(startFile,endFile);
 if(!fileBlock.endsWith(')'))throw Error('Protected-file closing delimiter missing');
 if(fileBlock.includes('with send-signal'))throw Error('Expected v5 production file response');
 const source=production.slice(0,startFile)+fileBlock.slice(0,-1)+' (with send-signal SIGKILL))'+production.slice(endFile);
 if(variant==='baseline')return source;
 const start=variant==='protected-file-eperm'?'(deny file-read* file-write*':variant==='mach-eperm'?'(deny mach-lookup':null;
 if(!start)throw Error('Unreviewed diagnostic variant');
 const at=source.indexOf(start),end=source.indexOf('\n;',at);
 if(at<0||end<0)throw Error('Policy shape changed');
 const block=source.slice(at,end),response=' (with send-signal SIGKILL)';
 if(block.split(response).length!==2)throw Error('Policy response shape changed');
 return source.slice(0,at)+block.replace(response,'')+source.slice(end);
}
module.exports={diagnosticProfile};
