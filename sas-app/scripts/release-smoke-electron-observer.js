'use strict';
// Independent of Electron/its reported exit status. Never signals any PID.
const {execFileSync}=require('node:child_process');
function check(ok,message){if(!ok)throw Error(message);}
function query(kind,id,run=execFileSync){
  check(['-p','-g'].includes(kind)&&Number.isSafeInteger(id)&&id>1,'Invalid owned process selector');
  let raw;
  try {raw=run('/bin/ps',[kind,String(id),'-ww','-o','pid=,ppid=,pgid=,lstart=,comm='],{encoding:'utf8',timeout:2000,maxBuffer:65536});}
  catch(e){if(e.status===1&&!String(e.stdout||'').trim()&&!String(e.stderr||'').trim())return [];throw e;}
  return String(raw).split('\n').filter(s=>s.trim()).map(line=>{
    const m=/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.{24})\s+(.+)$/.exec(line);check(m,'Ambiguous process observation');
    return {pid:+m[1],ppid:+m[2],pgid:+m[3],start:m[4],command:m[5]};
  });
}
function observer({supervisorPid,parentPid,queryProcesses=query}){
  let root,descendant; const observations=[];
  function anchor(){
    const rows=queryProcesses('-p',supervisorPid);check(rows.length===1,'Supervisor missing');const r=rows[0];
    check(r.pid===supervisorPid&&r.ppid===parentPid&&r.pgid===supervisorPid,'Supervisor ownership mismatch');
    if(root)check(r.start===root.start&&r.command===root.command,'Supervisor PID reused');else root={...r};
    return r;
  }
  return {
    anchor,
    orphan({childPid,appPid}){
      anchor();check(childPid!==appPid&&childPid!==supervisorPid&&appPid!==supervisorPid,'Invalid descendant IDs');
      const group=queryProcesses('-g',supervisorPid);check(group.every(r=>r.pgid===supervisorPid),'Foreign group observation');
      check(!group.some(r=>r.pid===appPid),'App still alive; early exit not proved');
      const child=group.find(r=>r.pid===childPid);check(child,'Owned child missing');
      check(child.command.endsWith('/Python')||child.command.endsWith('/python3'),'Unexpected fixture child executable');
      descendant={...child};observations.push({kind:'orphan-before-stop',root:{...root},child:{...child},appPid});
    },
    gone(){
      check(root,'No anchored supervisor');
      check(queryProcesses('-p',supervisorPid).length===0,'Supervisor PID remains or reused; cleanup unverified');
      check(queryProcesses('-g',supervisorPid).length===0,'Owned process group survives');
      if(descendant)check(queryProcesses('-p',descendant.pid).length===0,'Descendant PID remains or reused; cleanup unverified');
      observations.push({kind:'empty-owned-group'});
    },
    get observations(){return observations.slice();}
  };
}
module.exports={query,observer};
