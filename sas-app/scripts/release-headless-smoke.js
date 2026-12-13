#!/usr/bin/env node
'use strict';
// Functional packaged app proof, not an engine-only/check-only receipt generator.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const sandbox = require('./release-smoke-sandbox');
const { authenticatedClient } = require('./release-smoke-http');
const release = require('./rust-release-contract');
const { descriptor, sameDescriptor } = require('./release-smoke-helper-descriptor');
const { fileDigest, bundleInventory } = require('./release-publication');
const { requireThat } = sandbox;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const COVERAGE = Object.freeze(['packaged-default-core', 'synthetic-project-create', 'scene-create', 'musical-context', 'project-notes', 'close-reopen-persistence', 'owned-process-cleanup']);
const EXCLUDED = Object.freeze(['installed-plugins', 'audio-playback', 'audio-render', 'album-migration', 'full-engine-parity']);
function parseArgs(args) {
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]; requireThat(['--app', '--artifact', '--report', '--port'].includes(key) && args[i + 1] && !options[key.slice(2)], `Invalid/duplicate option: ${key}`);
    options[key.slice(2)] = args[i + 1];
  }
  requireThat(Object.keys(options).length === 4, 'Required: --app --artifact --report --port');
  requireThat(/^\d+$/.test(options.port), 'Invalid port'); options.port = Number(options.port);
  sandbox.portsFor(options.port);
  for (const key of ['app', 'artifact', 'report']) requireThat(path.isAbsolute(options[key]), `${key} must be absolute`);
  return options;
}
function operation(reply) {
  requireThat(reply && reply.success === true, `Tool/HTTP failure: ${JSON.stringify(reply)}`);
  const op = reply.data && typeof reply.data === 'object' ? reply.data : reply;
  requireThat(op.success === true, `Operation failure: ${JSON.stringify(op)}`);
  return op;
}
function unwrapJobResult(result) {
  // async-job-helper stores outcome.data (OperationResult) in changes.result; accept an explicit executor envelope too.
  if (result && Object.hasOwn(result, 'ok')) {
    requireThat(result.ok === true, `Job executor failed: ${JSON.stringify(result)}`);
    return operation(result.data);
  }
  return operation(result);
}
async function tool(call, action, params, { now = Date.now, pause = sleep, timeout = 60000 } = {}) {
  const first = operation(await call(action, params));
  const jobId = first.changes?.jobId ?? first.jobId;
  if (!jobId) return first.changes || {};
  const until = now() + timeout;
  while (now() < until) {
    const op = operation(await call('wait_for_job', { jobId, timeoutSeconds: Math.min(10, Math.max(1, Math.ceil((until - now()) / 1000))) }));
    const job = op.changes;
    requireThat(job?.id === jobId, 'Job ID mismatch');
    if (job.status === 'completed') return unwrapJobResult(job.result).changes || {};
    requireThat(job.status === 'running' || job.status === 'queued', `Job did not complete: ${JSON.stringify(job)}`);
    requireThat(job.stillWaiting === true, 'Malformed pending job');
    await pause(50);
  }
  throw new Error(`Job timeout: ${action}; mutation is not retried`);
}
async function syntheticProof({ call, contract, validateProject = p => sandbox.canonical(p), timing }) {
  const exec = (action, params = {}) => tool(call, action, params, timing);
  const name = `Release-${contract.nonce.slice(0, 12)}`;
  const note = `${name}: persisted synthetic app proof`;
  function project(p) {
    requireThat(typeof p.projectId === 'string' && p.projectId.length > 0 && typeof p.path === 'string' && p.path.endsWith('.sasproject'), 'No Rust synthetic project identity');
    requireThat(sandbox.inside(p.path, contract.paths.projects), 'Project escaped owned storage');
    requireThat(validateProject(p.path) === p.path, 'Project path is not canonical');
    return p;
  }
  const a = project(await exec('create_project', { name }));
  const scene = await exec('scene_create', { name: 'Synthetic Verse', barLength: 4 });
  requireThat(typeof scene.sceneId === 'string' && scene.sceneId.length > 0, 'Missing scene ID');
  await exec('scene_activate', { sceneId: scene.sceneId });
  await exec('set_musical_context', { bpm: 96, key: 'A minor', chords: 'Am - F - C - G', genre: 'house' });
  await exec('sas_project_notes_write', { body: note, mode: 'replace' });
  async function readback() {
    const scenes = await exec('scene_get_all');
    requireThat(Array.isArray(scenes.scenes) && scenes.scenes.some(s => s.id === scene.sceneId && s.name === 'Synthetic Verse'), 'Scene readback mismatch');
    await exec('scene_activate', { sceneId: scene.sceneId });
    const context = await exec('get_musical_context');
    // get_musical_context reports bpmStale only when true (engine unreachable, 120 fallback); absent = a fresh engine read.
    requireThat(context.bpm === 96 && (context.bpmStale === undefined || context.bpmStale === false) && context.genre === 'house' && String(context.key).toLowerCase() === 'a minor' && context.chordProgression === 'Am - F - C - G', 'Musical-context readback mismatch');
    const notes = await exec('sas_project_notes_read');
    requireThat(notes.body === note, 'Project notes readback mismatch');
    return { sceneId: scene.sceneId, context, notesSha256: crypto.createHash('sha256').update(notes.body).digest('hex') };
  }
  const before = await readback();
  const b = project(await exec('create_project', { name: name + '-other' }));
  requireThat(b.projectId !== a.projectId && b.path !== a.path, 'Second project reused first identity');
  const switched = await exec('project_switch', { projectId: a.projectId });
  requireThat(switched.projectId === a.projectId && switched.projectPath === a.path, 'Switch did not reopen original project');
  const after = await readback();
  const closed = await exec('project_close');
  requireThat(closed.closed === true && closed.unsaved === false, 'Project close did not commit');
  // A real close/open, not merely an in-memory switch, proves the final committed package too.
  const reopened = await exec('project_open', { path: a.path });
  requireThat(reopened.projectId === a.projectId && reopened.kind === 'core', 'Close/reopen identity mismatch');
  const afterReopen = await readback();
  const finalClose = await exec('project_close');
  requireThat(finalClose.closed === true && finalClose.unsaved === false, 'Final close did not commit');
  return { projectId: a.projectId, projectPath: a.path, before, after, afterReopen };
}
async function waitAck(session, signal, owner, { now = Date.now, pause = sleep, read = release.regular } = {}) {
  const until = now() + 60000;
  while (now() < until) {
    signal.throwIfAborted();
    owner?.assertRunning();
    try {
      const ack = JSON.parse(read(session.contract.ack)); sandbox.validateAck(ack, session.contract); return ack;
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    await pause(100);
  }
  throw new Error('Packaged bootstrap integration missing/timed out; no proof');
}
// A passing mocked suite is not a native confinement review. This receipt is produced/reviewed separately.
function assertSafetyReview(appRoot, ready, binding, read = release.regular) {
  const ref = ready.evidence?.smokeSandbox;
  requireThat(ref && /^release-evidence\/[\w.-]+\.json$/.test(ref.file) && /^[a-f0-9]{64}$/.test(ref.sha256), 'Missing parent-reviewed smoke sandbox evidence');
  const bytes = read(path.join(appRoot, 'build', ref.file));
  requireThat(release.sha256(bytes) === ref.sha256, 'Stale sandbox review receipt');
  const review = JSON.parse(bytes);
  requireThat(review.schema === 1 && review.kind === 'smoke-sandbox-review' && review.status === 'passed', 'Sandbox review is pending');
  requireThat(review.appSourceSha256 === binding.appSourceSha256 && review.inventorySha256 === binding.inventorySha256 && review.osRelease === os.release(), 'Sandbox review is not for this source/candidate/OS');
  for (const check of ['protected-files', 'scratch-writes', 'descendant-inheritance', 'cfprefsd-mach', 'loopback-network', 'electron-owned-preferences', 'electron-temp-cache']) {
    const evidence = review.controls?.[check];
    requireThat(evidence?.status === 'passed' && /^release-evidence\/[\w.-]+\.json$/.test(evidence.file || '') && /^[a-f0-9]{64}$/.test(evidence.sha256 || ''), `Missing native control evidence: ${check}`);
    const control = read(path.join(appRoot, 'build', evidence.file));
    requireThat(release.sha256(control) === evidence.sha256, `Stale native control: ${check}`);
  }
  return bytes;
}
// S-871 P12: the confined app's main-entry gate reads this exact reviewed copy (0400) from the owned control dir.
function placeReviewCopy(control, bytes) {
  requireThat(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= 65536, 'Reviewed sandbox receipt bytes required');
  fs.writeFileSync(path.join(control, 'smoke-sandbox-review.json'), bytes, { flag: 'wx', mode: 0o400 });
}
async function run(options, deps = {}) {
  const env = deps.env || process.env;
  requireThat(env.SAS_REQUIRE_ISOLATED_HOME === '1', 'Isolated HOME flag required');
  requireThat(!env.SAS_ENGINE_IMPL && !env.SAS_CORE_BIN, 'Engine overrides forbidden: prove packaged default');
  requireThat((deps.platform || process.platform) === 'darwin', 'Seatbelt launcher requires macOS');
  const appRoot = path.resolve(__dirname, '..');
  const ready = (deps.readiness || release.assertReadiness)(appRoot);
  const validateMetadata = deps.metadata || require('./process-metadata-artifact').validate;
  const session = (deps.prepare || sandbox.prepare)({ ...options, api: options.port, home: env.HOME, realHome: os.userInfo().homedir, validateMetadata });
  const nativeDir = path.join(options.app, 'Contents/Resources/sas-core/arm64');
  const manifest = (deps.stage || release.validateStage)(nativeDir, ready, { packaged: true });
  const digest = deps.digest || fileDigest; const inventory = deps.inventory || bundleInventory;
  const metadataHelper = descriptor(validateMetadata(appRoot, path.join(options.app, 'Contents/Resources'), true));
  requireThat(sameDescriptor(metadataHelper, session.contract.metadataHelper), 'Prepared metadata helper mismatch');
  const binding = { metadataHelper, coreCommit: manifest.core.commit, childCommit: manifest.hostChild.commit,
    appSourceSha256: ready.appSourceSha256, artifactSha256: await digest(options.artifact), inventorySha256: await inventory(options.app) };
  const reviewed = (deps.safetyReview || assertSafetyReview)(appRoot, ready, binding);
  // Without a reviewed copy the packaged app keeps PACKAGED_SMOKE_CUTOVER_PENDING (fail closed).
  if (reviewed !== undefined) (deps.placeReview || placeReviewCopy)(session.control, reviewed);
  const controller = new AbortController(); const total = setTimeout(() => controller.abort(new Error('Smoke total deadline')), 240000);
  const abort = () => controller.abort(new Error('Smoke interrupted'));
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, abort);
  let processOwner; let releasePorts; let failure; let proof; let ack; let client;
  try {
    releasePorts = await (deps.reserve || sandbox.reservePorts)(session.contract.ports);
    // Reservation release is not a race closure. Authentication on one retained socket gates mutations.
    await releasePorts(); releasePorts = null;
    controller.signal.throwIfAborted();
    processOwner = (deps.launch || sandbox.launch)(session);
    if (processOwner.ready) await processOwner.ready(controller.signal);
    ack = await (deps.waitAck || waitAck)(session, controller.signal, processOwner);
    processOwner.assertIdentity(ack);
    client = (deps.client || authenticatedClient)(session.contract, ack, controller.signal);
    await client.authenticate();
    const call = async (action, params) => {
      controller.signal.throwIfAborted(); processOwner.assertIdentity(ack);
      return client.call(action, params);
    };
    proof = await syntheticProof({ call, contract: session.contract, validateProject: deps.validateProject });
    processOwner.assertIdentity(ack);
  } catch (e) { failure = e; }
  finally {
    try { client?.close(); } catch (e) { failure = e; }
    try { if (releasePorts) await releasePorts(); if (processOwner) await processOwner.stop(); }
    catch (e) { failure = new Error(`${failure ? failure.message + '; ' : ''}cleanup: ${e.message}`); }
    clearTimeout(total); for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.removeListener(sig, abort);
  }
  if (!failure && controller.signal.aborted) failure = controller.signal.reason;
  if (!failure) {
    try {
      requireThat(sameDescriptor(metadataHelper, validateMetadata(appRoot, path.join(options.app, 'Contents/Resources'), true)), 'Metadata helper changed during proof');
      requireThat(await digest(options.artifact) === binding.artifactSha256 && await inventory(options.app) === binding.inventorySha256, 'Candidate bytes changed during proof');
      requireThat((deps.readiness || release.assertReadiness)(appRoot).appSourceSha256 === binding.appSourceSha256, 'App source changed during proof');
    } catch (e) { failure = e; }
  }
  const receipt = { schema: 1, kind: 'headless', status: failure ? 'failed' : 'passed', ...binding,
    coverage: COVERAGE, excluded: EXCLUDED, ...(failure ? { error: failure.message } : { proof, identity: 'supervised packaged core + connection-authenticated app' }),
    bootstrapNonce: session.contract.nonce, runtime: session.runtime };
  // O_EXCL: never retain or overwrite an earlier passing report. No readiness mutation here.
  (deps.writeReport || ((file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })))(options.report, receipt);
  if (failure) throw failure;
  return receipt;
}
module.exports = { waitAck, assertSafetyReview, placeReviewCopy, parseArgs, operation, unwrapJobResult, tool, syntheticProof, run, COVERAGE, EXCLUDED };
if (require.main === module) run(parseArgs(process.argv.slice(2))).catch(e => { console.error(e.message); process.exitCode = 1; });
