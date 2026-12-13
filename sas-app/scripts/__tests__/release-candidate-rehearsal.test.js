'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const rehearsal = require('../release-candidate-rehearsal');
const smoke = require('../release-headless-smoke');
const contract = require('../rust-release-contract');
const hash = digit => digit.repeat(64);
const metadata = () => ({ schema: 1, relativePath: 'release-smoke/arm64/owned-process-metadata', sha256: hash('5'), stageReceiptSha256: hash('6') });
function fixture() {
  const scratch = '/private/tmp/sas-candidate-rehearsal-' + 'a'.repeat(32);
  const audit = Buffer.from(JSON.stringify({ schema: 1, status: 'pending', importer: 'pending', blockers: ['cutover incomplete', 'provenance pending', 'importer review pending'] }));
  const review = { schema: 1, kind: 'candidate-rehearsal-review', scope: 'synthetic-project-only', scratch, app: scratch + '/image/Signals & Sorcery.app', artifact: scratch + '/candidate.dmg', appSourceSha256: hash('1'), coreCommit: 'a'.repeat(40), childCommit: 'b'.repeat(40), artifactSha256: hash('2'), inventorySha256: hash('3'), metadataHelper: metadata(), importerArtifact: 'absent', releaseReadinessSha256: contract.sha256(audit), smokeSandbox: { file: 'release-evidence/review.json', sha256: hash('4') } };
  let reviewBytes = Buffer.from(JSON.stringify(review));
  const options = { file: '/private/tmp/review.json', sha256: contract.sha256(reviewBytes) };
  const env = { HOME: scratch + '/home', CFFIXED_USER_HOME: scratch + '/home', SAS_REQUIRE_ISOLATED_HOME: '1' };
  const calls = []; const reports = [];
  const io = {
    appRoot: '/isolated/app', read(file) { calls.push('read:' + path.basename(file)); return file === options.file ? reviewBytes : audit; },
    sourceHash: () => review.appSourceSha256, digest: async () => review.artifactSha256, inventory: async () => review.inventorySha256,
    stage: () => ({ core: { commit: review.coreCommit }, hostChild: { commit: review.childCommit } }), metadata, noRetired: () => calls.push('no-retired'),
    safety(identity, binding) { calls.push('safety'); assert.equal(identity.status, undefined); assert.equal(identity.evidence.cutover, undefined); assert.deepEqual(binding, review); },
    paths: () => calls.push('paths'),
    async runSmoke(opts, deps) {
      calls.push('adapter');
      assert.deepEqual(Object.keys(deps).sort(), ['env', 'readiness', 'stage', 'writeReport']);
      assert.equal(deps.readiness().evidence.smokeSandbox.file, review.smokeSandbox.file);
      deps.stage(review.app + '/Contents/Resources/sas-core/arm64');
      const result = { kind: 'headless', status: 'passed', coreCommit: review.coreCommit, childCommit: review.childCommit, appSourceSha256: review.appSourceSha256, artifactSha256: review.artifactSha256, inventorySha256: review.inventorySha256, metadataHelper: metadata(), proof: { actualAdapterOutcomeSentinel: true }, bootstrapNonce: hash('a'), runtime: '/owned/runtime', identity: 'adapter identity' };
      deps.writeReport(opts.report, result); return result;
    },
    write(file, result) { reports.push({ file, result }); },
  };
  return { review, io, options, env, calls, reports, setReview(value) { reviewBytes = Buffer.from(JSON.stringify(value)); options.sha256 = contract.sha256(reviewBytes); } };
}
test('CLI accepts only exact review pin; no skip/publish/engine override option', () => {
  assert.deepEqual(rehearsal.parseArgs(['--review','/private/tmp/review.json','--review-sha256',hash('a')]), { file:'/private/tmp/review.json',sha256:hash('a') });
  for (const args of [[],['--publish'],['--review','relative','--review-sha256',hash('a')],['--review','/review','--review-sha256',hash('a'),'--skip-safety','1']]) assert.throws(()=>rehearsal.parseArgs(args));
});
test('production wiring reuses existing supervised authenticated adapter',()=>{assert.equal(rehearsal.makeIO().runSmoke,smoke.run);});
test('pending audits remain pending and persisted observation cannot be a release receipt',async()=>{
 const f=fixture();const out=await rehearsal.run(f.options,f.io,f.env);
 assert.equal(out.kind,'candidate-rehearsal-observation');assert.equal(out.status,'observed');assert.equal(out.releaseEligible,false);assert.equal(out.publicationReady,false);assert.equal(out.auditDisposition,'not-assessed');
 assert.equal(out.releaseAuditSnapshot.status,'pending');assert.equal(out.releaseAuditSnapshot.importer,'pending');assert.equal(out.releaseAuditSnapshot.blockers.length,3);
 assert.ok(out.auditsNotSatisfied.includes('static-and-derived-code-provenance'));assert.equal(f.reports.length,1);assert.equal(f.reports[0].result,out);
 assert.equal(f.calls.filter(x=>x==='adapter').length,1);assert.equal(f.calls.filter(x=>x==='safety').length,2);assert.ok(f.calls.indexOf('safety')<f.calls.indexOf('adapter'));
 assert.equal(out.kind==='headless'||out.kind==='rehearsal'||out.status==='passed',false);
});
for(const key of ['skipSafety','publish','evidence','status'])test('extra review field refused: '+key,async()=>{const f=fixture();f.setReview({...f.review,[key]:true});await assert.rejects(rehearsal.run(f.options,f.io,f.env),/schema/);assert.ok(!f.calls.includes('adapter'));assert.equal(f.reports.length,0);});
for(const key of ['scratch','app','artifact','coreCommit','childCommit','appSourceSha256','importerArtifact','metadataHelper','smokeSandbox'])test('invalid review binding refused: '+key,async()=>{const f=fixture();f.setReview({...f.review,[key]:'invalid'});await assert.rejects(rehearsal.run(f.options,f.io,f.env));assert.ok(!f.calls.includes('adapter'));});
for(const key of ['HOME','CFFIXED_USER_HOME','SAS_REQUIRE_ISOLATED_HOME','SAS_ENGINE_IMPL','SAS_CORE_BIN'])test('unsafe environment refuses before adapter: '+key,async()=>{const f=fixture();await assert.rejects(rehearsal.run(f.options,f.io,{...f.env,[key]:'wrong'}));assert.ok(!f.calls.includes('adapter'));});
for(const fault of ['review','source','audit','stage','helper','artifact','inventory','retired','safety'])test('prelaunch '+fault+' mismatch stops without adapter',async()=>{
 const f=fixture();
 if(fault==='review')f.options.sha256=hash('9');
 if(fault==='source')f.io.sourceHash=()=>hash('9');
 if(fault==='audit'){const read=f.io.read;f.io.read=p=>p===f.options.file?read(p):Buffer.from('{}');}
 if(fault==='stage')f.io.stage=()=>({core:{commit:'c'.repeat(40)},hostChild:{commit:f.review.childCommit}});
 if(fault==='helper')f.io.metadata=()=>({...metadata(),sha256:hash('9')});
 if(fault==='artifact')f.io.digest=async()=>hash('9');
 if(fault==='inventory')f.io.inventory=async()=>hash('9');
 if(fault==='retired')f.io.noRetired=()=>{throw Error('retired artifact');};
 if(fault==='safety')f.io.safety=()=>{throw Error('seven controls incomplete');};
 await assert.rejects(rehearsal.run(f.options,f.io,f.env));assert.ok(!f.calls.includes('adapter'));
 if(f.reports.length)assert.equal(f.reports[0].result.status,'failed');
});
test('cleanup failure is failed non-release evidence even after functional adapter progress',async()=>{
 const f=fixture();f.io.runSmoke=async(opts,deps)=>{deps.writeReport(opts.report,{kind:'headless',status:'failed',error:'cleanup unverified'});throw Error('cleanup unverified');};
 await assert.rejects(rehearsal.run(f.options,f.io,f.env),/cleanup/);assert.equal(f.reports[0].result.status,'failed');assert.equal(f.reports[0].result.proof,undefined);
});
test('late inventory drift cannot retain a successful observation',async()=>{const f=fixture();let n=0;f.io.inventory=async()=>++n===1?f.review.inventorySha256:hash('9');await assert.rejects(rehearsal.run(f.options,f.io,f.env),/bundle changed/);assert.equal(f.reports[0].result.status,'failed');});
test('missing report is not substituted with exit zero',async()=>{const f=fixture();f.io.runSmoke=async()=>({kind:'headless',status:'passed'});await assert.rejects(rehearsal.run(f.options,f.io,f.env),/completed adapter/);});
test('adapter cannot write another path or duplicate its report',async()=>{for(const duplicate of [false,true]){const f=fixture();f.io.runSmoke=async(opts,deps)=>{if(duplicate)deps.writeReport(opts.report,{});deps.writeReport(duplicate?opts.report:'/elsewhere',{});};await assert.rejects(rehearsal.run(f.options,f.io,f.env),/report/);assert.equal(f.reports.length,1);assert.equal(f.reports[0].result.status,'failed');}});
test('exclusive output failure propagates without readiness mutation',async()=>{const f=fixture();f.io.write=()=>{throw Error('EEXIST');};await assert.rejects(rehearsal.run(f.options,f.io,f.env),/EEXIST/);});

test('concrete stage adapter checks converter bytes without asserting importer audit completion',t=>{
 const call=t.mock.method(contract,'validateStage',()=>({stageSentinel:true}));const f=fixture();
 const io=rehearsal.makeIO('/isolated/app');
 for(const presence of ['present','absent']){
  io.stage('/candidate/native',{...f.review,importerArtifact:presence});
  const args=call.mock.calls.at(-1).arguments;
  assert.deepEqual(args,[ '/candidate/native',{coreCommit:f.review.coreCommit,childCommit:f.review.childCommit,importer:presence==='present'?'shipped':'retired'},{packaged:true}]);
 }
});
test('concrete safety adapter invokes unchanged seven-control verifier',t=>{
 const call=t.mock.method(smoke,'assertSafetyReview',()=>{});const io=rehearsal.makeIO('/isolated/app');const f=fixture();
 io.safety({evidence:{smokeSandbox:f.review.smokeSandbox}},f.review);
 assert.deepEqual(call.mock.calls[0].arguments,['/isolated/app',{evidence:{smokeSandbox:f.review.smokeSandbox}},f.review]);
});

for(const fault of ['source','audit','helper','artifact','safety'])test('post-cleanup '+fault+' drift refuses observation',async()=>{
 const f=fixture(),adapter=f.io.runSmoke;
 f.io.runSmoke=async(...args)=>{const result=await adapter(...args);
  if(fault==='source')f.io.sourceHash=()=>hash('9');
  if(fault==='audit'){const read=f.io.read;f.io.read=p=>p===f.options.file?read(p):Buffer.from('{}');}
  if(fault==='helper')f.io.metadata=()=>({...metadata(),sha256:hash('9')});
  if(fault==='artifact')f.io.digest=async()=>hash('9');
  if(fault==='safety')f.io.safety=()=>{throw Error('control changed');};
  return result;
 };
 await assert.rejects(rehearsal.run(f.options,f.io,f.env));assert.equal(f.reports.length,1);assert.equal(f.reports[0].result.status,'failed');assert.equal(f.reports[0].result.proof,undefined);
});
