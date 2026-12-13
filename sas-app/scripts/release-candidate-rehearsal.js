#!/usr/bin/env node
'use strict';
/** Explicitly non-release candidate observation. No build, mount, sign, upload or effects on import. */
const fs = require('node:fs');
const path = require('node:path');
const c = require('./rust-release-contract');
const smoke = require('./release-headless-smoke');
const publication = require('./release-publication');
const helper = require('./process-metadata-artifact');
const { descriptor, sameDescriptor } = require('./release-smoke-helper-descriptor');
const APP = path.resolve(__dirname, '..');
const HASH = /^[a-f0-9]{64}$/;
const REV = /^[a-f0-9]{40}$/;
const KEYS = ['schema', 'kind', 'scope', 'scratch', 'app', 'artifact', 'appSourceSha256', 'coreCommit', 'childCommit', 'artifactSha256', 'inventorySha256', 'metadataHelper', 'importerArtifact', 'releaseReadinessSha256', 'smokeSandbox'];
const UNAUDITED = Object.freeze(['cutover', 'static-and-derived-code-provenance', 'importer-delivery-or-retirement', 'full-engine-parity', 'publication-readiness']);
function need(ok, message) { if (!ok) throw new Error(message); }
function parseArgs(args) {
  need(args.length === 4 && args[0] === '--review' && args[2] === '--review-sha256' && path.isAbsolute(args[1]) && HASH.test(args[3]), 'Required: --review ABSOLUTE_JSON --review-sha256 SHA256');
  return { file: args[1], sha256: args[3] };
}
function validateReview(r) {
  need(r && typeof r === 'object' && !Array.isArray(r) && Object.keys(r).length === KEYS.length && KEYS.every(k => Object.hasOwn(r, k)), 'Exact candidate review schema required');
  need(r.schema === 1 && r.kind === 'candidate-rehearsal-review' && r.scope === 'synthetic-project-only', 'Non-release candidate review required');
  need(typeof r.scratch === 'string' && /^\/private\/tmp\/sas-candidate-rehearsal-[a-f0-9]{32}$/.test(r.scratch), 'Exact owned candidate scratch required');
  need(r.app === `${r.scratch}/image/Signals & Sorcery.app` && r.artifact === `${r.scratch}/candidate.dmg`, 'Review must bind owned prepared candidate paths');
  for (const key of ['appSourceSha256', 'artifactSha256', 'inventorySha256', 'releaseReadinessSha256']) need(HASH.test(r[key]), `Invalid ${key}`);
  need(REV.test(r.coreCommit) && REV.test(r.childCommit), 'Full matching native revision pins required');
  need(['present', 'absent'].includes(r.importerArtifact), 'Importer artifact presence is required, not an audit disposition');
  descriptor(r.metadataHelper);
  need(r.smokeSandbox && Object.keys(r.smokeSandbox).length === 2 && /^release-evidence\/[\w.-]+\.json$/.test(r.smokeSandbox.file) && HASH.test(r.smokeSandbox.sha256), 'Exact existing safety-review reference required');
  return r;
}
function makeIO(appRoot = APP) {
  return {
    appRoot, read: c.regular, sourceHash: () => c.sourceHash(appRoot),
    digest: publication.fileDigest, inventory: publication.bundleInventory,
    stage: (dir, review) => c.validateStage(dir, { coreCommit: review.coreCommit, childCommit: review.childCommit, importer: review.importerArtifact === 'present' ? 'shipped' : 'retired' }, { packaged: true }),
    metadata: resources => helper.validate(appRoot, resources, true),
    noRetired: c.assertNoRetired,
    safety: (ready, binding) => smoke.assertSafetyReview(appRoot, ready, binding),
    paths(review) {
      for (const folder of [review.scratch, `${review.scratch}/home`]) {
        const st = fs.lstatSync(folder);
        need(st.isDirectory() && !st.isSymbolicLink() && st.uid === process.getuid() && (st.mode & 0o7777) === 0o700 && fs.realpathSync(folder) === folder, 'Private canonical owned scratch required');
      }
      need(fs.readdirSync(`${review.scratch}/home`).length === 0, 'Rehearsal HOME must be fresh');
      need(!fs.existsSync(`${review.scratch}/report.json`), 'Rehearsal report must be fresh');
      need(fs.realpathSync(review.app) === review.app && fs.realpathSync(review.artifact) === review.artifact, 'Canonical prepared candidate required');
      need(fs.lstatSync(review.artifact).isFile() && !fs.lstatSync(review.artifact).isSymbolicLink(), 'Regular candidate artifact required');
    },
    runSmoke: smoke.run,
    write: (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 }),
  };
}
async function run(options, io = makeIO(), env = process.env) {
  need(options && path.isAbsolute(options.file) && HASH.test(options.sha256), 'Pinned review required');
  const raw = io.read(options.file);
  need(c.sha256(raw) === options.sha256, 'Review bytes changed');
  const review = validateReview(JSON.parse(raw));
  need(env.HOME === `${review.scratch}/home` && env.CFFIXED_USER_HOME === env.HOME && env.SAS_REQUIRE_ISOLATED_HOME === '1', 'Exact isolated rehearsal HOME required');
  need(!env.SAS_ENGINE_IMPL && !env.SAS_CORE_BIN, 'Rehearsal proves packaged default, no engine overrides');
  io.paths(review);
  const report = `${review.scratch}/report.json`;
  const resources = `${review.app}/Contents/Resources`;
  const nativeDir = `${resources}/sas-core/arm64`;
  let readinessSnapshot;
  // This is an identity view, NOT a ready release object. Missing audits stay missing.
  function identityView() {
    need(c.sha256(io.read(options.file)) === options.sha256, 'Review changed during rehearsal');
    need(io.sourceHash() === review.appSourceSha256, 'Candidate app source changed');
    const bytes = io.read(path.join(io.appRoot, 'build/rust-release-readiness.json'));
    need(c.sha256(bytes) === review.releaseReadinessSha256, 'Release audit snapshot changed');
    const current = JSON.parse(bytes);
    need(current.schema === 1 && ['pending', 'ready'].includes(current.status), 'Unrecognized release audit snapshot');
    readinessSnapshot = { status: current.status, blockers: current.blockers || [], importer: current.importer };
    return { coreCommit: review.coreCommit, childCommit: review.childCommit, appSourceSha256: review.appSourceSha256, evidence: { smokeSandbox: review.smokeSandbox } };
  }
  function stage(dir) {
    need(dir === nativeDir, 'Unexpected native stage');
    return io.stage(dir, review);
  }
  async function bindings() {
    const identity = identityView();
    io.noRetired(resources);
    const manifest = stage(nativeDir);
    need(manifest.core.commit === review.coreCommit && manifest.hostChild.commit === review.childCommit, 'Native revision mismatch');
    need(sameDescriptor(io.metadata(resources), review.metadataHelper), 'Candidate metadata helper changed');
    need(await io.digest(review.artifact) === review.artifactSha256, 'Candidate artifact changed');
    need(await io.inventory(review.app) === review.inventorySha256, 'Candidate bundle changed');
    io.safety(identity, review); // existing seven native controls/source/candidate/OS gate, never a bypass
  }
  let captured; let failure;
  try {
    await bindings();
    const result = await io.runSmoke({ app: review.app, artifact: review.artifact, report, port: 21843 }, {
      env, readiness: identityView, stage,
      // Keep the existing production supervisor, HTTP auth, admission and syntheticProof.
      // Suppress only its on-disk release-shaped receipt; retain the actual outcome in memory.
      writeReport(file, value) {
        need(file === report && !captured, 'Unexpected or duplicate adapter report');
        captured = value;
      },
    });
    need(captured === result && captured?.kind === 'headless' && captured.status === 'passed', 'No completed adapter observation');
    for (const key of ['coreCommit', 'childCommit', 'appSourceSha256', 'artifactSha256', 'inventorySha256']) need(captured[key] === review[key], `Observed ${key} mismatch`);
    need(sameDescriptor(captured.metadataHelper, review.metadataHelper), 'Observed helper mismatch');
    await bindings();
  } catch (error) { failure = error; }
  const observation = {
    schema: 1, kind: 'candidate-rehearsal-observation', status: failure ? 'failed' : 'observed',
    releaseEligible: false, publicationReady: false, auditDisposition: 'not-assessed', auditsNotSatisfied: UNAUDITED,
    reviewSha256: options.sha256, expectedCandidate: review, releaseAuditSnapshot: readinessSnapshot,
    coverage: smoke.COVERAGE, excluded: [...smoke.EXCLUDED, ...UNAUDITED, 'download-artifact-equivalence', 'production-signing-equivalence'],
    ...(failure ? { error: failure.message } : { proof: captured.proof, bootstrapNonce: captured.bootstrapNonce, runtime: captured.runtime, identity: captured.identity }),
  };
  io.write(report, observation);
  if (failure) throw failure;
  return observation;
}
module.exports = { run, parseArgs, validateReview, makeIO, UNAUDITED };
if (require.main === module) run(parseArgs(process.argv.slice(2))).catch(error => { console.error(error.message); process.exitCode = 1; });
