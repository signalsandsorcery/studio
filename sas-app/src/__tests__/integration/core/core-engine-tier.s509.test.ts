/**
 * @jest-environment node
 *
 * S-509 (L5 slice S8, doc 12 §5.2 "the engine tier against the core in CI form"): the app's own engine client and
 * reply parsers against a REAL `sas-core`, end to end over the wire: identity and capabilities (S1), the package
 * lifecycle (S2: new, save, close, reopen), the snapshot the S3 store parses, intents for a scene, a track, MIDI notes
 * and the mix (S4), undo / redo, a client batch id sent twice (S-504, D31), panel data (S6), and the core's own guard
 * (it refuses the live ports and the live tree).
 *
 * Run it ONLY with `npm run test:core -- --core-bin <path>` (scripts/run-core-tests-isolated.js + jest.core.config.js):
 * the runner makes a fresh lab root in the temp dir (HOME + CFFIXED_USER_HOME inside it, SAS_REQUIRE_ISOLATED_HOME=1)
 * and points the core at it with `--lab-root`. r3 (S6, the S8 red team): the default jest config ignores this folder,
 * the suite is skipped unless BOTH `SAS_CORE_BIN` and `SAS_CORE_TEST_LAB_ROOT` (set only by that runner) are set,
 * and the isolated-home check runs before the first spawn, so no core ever runs under the real profile.
 *
 * Never the live engine: the port is 12530 (outside the proof harness's 12480-12492 app fallback range;
 * `SAS_CORE_TEST_PORT` overrides; 9998-10010, 7655, 19100 and 17655 are refused here
 * and by the core), and EngineTestClient refuses a port something already listens on. The only process started is the
 * core, owned by EngineTestClient (killed by pid in afterAll, SAS_EXIT_WITH_PARENT=1 besides).
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EngineTestClient } from './engine-test-client';
import { currentIsolatedHomeViolation } from '../../../test/helpers/isolated-engine-home';
import { EngineClient } from '../../../audio-engine/engine-client';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { CORE_PROFILE } from '../../../main/services/engine-profile';
import { checkEngineIdentity } from '../../../main/services/engine-identity';
import { capabilitiesFromMethods } from '../../../main/services/engine-capabilities';
import { parseCoreBuildMarker } from '../../../main/services/engine-launch-check';
import { parseCloseReply, parseOpenReply, parseSaveReply, parseSnapshotHead, type CoreCloseReply } from '../../../main/services/core-project-client';
import { buildIntentBatchRequest, parseLogReply, parsePutDataReply, parseStepReply, parseSubmitReply } from '../../../main/services/core-intents';
import { parseCoreClips, parseCoreSnapshot, coreTracks, findCoreTrack } from '../../../main/services/core-document';

const CORE_BIN = process.env.SAS_CORE_BIN ?? '';
const LAB_ROOT = process.env.SAS_CORE_TEST_LAB_ROOT ?? '';
const PORT = Number(process.env.SAS_CORE_TEST_PORT ?? '12530');
const LIVE_PORT = (p: number): boolean => (p >= 9998 && p <= 10010) || p === 7655 || p === 19100 || p === 17655;
const describeCore = CORE_BIN && LAB_ROOT ? describe : describe.skip;
const ACTOR = 'cli';

/** A BridgeResult's data, or a thrown error naming the method (the tier fails loudly on a refusal it did not expect). */
function must<T>(method: string, r: BridgeResult<T>): T {
  if (!r.ok) throw new Error(`${method} failed: ${r.errorCode ?? ''} ${r.error ?? ''}`.trim());
  return r.data as T;
}

/** A parsed reply that must be ok: on a refusal the failure names the core's code and message (not just `ok: false`). */
function expectOk<T extends { ok: boolean }>(what: string, r: T): T {
  if (!r.ok) throw new Error(`${what}: ${JSON.stringify(r)}`);
  return r;
}

describeCore('engine core tier (S-509, a real sas-core)', () => {
  let spawner: EngineTestClient | null = null;
  let engine: EngineClient | null = null;
  let home = '';
  let build: 'lab' | 'production' | null = null;
  let pkg = '';
  const ids = { scene: randomUUID(), kick: randomUUID(), kickClip: randomUUID(), snare: randomUUID(), snareClip: randomUUID() };

  const call = async (method: string, params: Record<string, unknown> = {}): Promise<BridgeResult<unknown>> => {
    const e = engine as EngineClient;
    switch (method) {
      case 'intent.submit':
        return e.coreIntentSubmit(params);
      case 'intent.undo':
        return e.coreIntentStep(true, params);
      case 'intent.redo':
        return e.coreIntentStep(false, params);
      case 'intent.log':
        return e.coreIntentLog(params);
      case 'entity.putData':
        return e.coreEntityPutData(params);
      default:
        return e.coreAppDataCall(method, params);
    }
  };
  const snapshot = async () => {
    const raw = must('project.snapshot', await (engine as EngineClient).coreProjectSnapshot());
    const doc = parseCoreSnapshot(raw, Date.now());
    if (!doc.ok) throw new Error(`the app could not parse the core's snapshot at ${doc.path}: ${doc.why}`);
    return doc.value;
  };

  beforeAll(async () => {
    if (LIVE_PORT(PORT)) throw new Error(`SAS_CORE_TEST_PORT=${PORT} is a live S&S port`);
    // S6: the isolation check BEFORE the first spawn (the --check-only probe below), not only in EngineTestClient.
    const violation = currentIsolatedHomeViolation();
    if (violation) throw new Error(`[core tier] ${violation}`);
    home = process.env.HOME ?? '';
    // The build decides the flags: a lab core needs --lab-root (its HOME must sit inside it), a production core
    // --crash-log (an existing canonical folder). --check-only binds nothing.
    const crashDir = path.join(home, 'Library', 'Logs');
    fs.mkdirSync(crashDir, { recursive: true });
    const probe = (extra: string[]) =>
      spawnSync(CORE_BIN, ['--port', String(PORT), '--use-dummy-device', ...extra, '--check-only'], { encoding: 'utf8', timeout: 10_000 });
    let check = probe(LAB_ROOT ? ['--lab-root', LAB_ROOT] : []);
    build = parseCoreBuildMarker(check.stdout ?? '');
    if (build === null && LAB_ROOT) {
      check = probe(['--crash-log', fs.realpathSync(crashDir)]);
      build = parseCoreBuildMarker(check.stdout ?? '');
    }
    if (check.status !== 0 || build === null) {
      throw new Error(`sas-core --check-only refused (exit ${String(check.status)}): ${(check.stderr ?? '').trim()} ${(check.stdout ?? '').trim()}`);
    }
    const extra = build === 'lab' ? (LAB_ROOT ? ['--lab-root', LAB_ROOT] : []) : ['--crash-log', fs.realpathSync(crashDir)];
    spawner = new EngineTestClient(PORT, true, CORE_BIN, extra);
    await spawner.start();
    engine = new EngineClient({ enginePort: PORT });
    await engine.initialize();
    pkg = path.join(home, 'Projects', 'S8 Tier.sasproject');
    fs.mkdirSync(path.dirname(pkg), { recursive: true });
  }, 60_000);

  afterAll(async () => {
    await engine?.shutdown().catch(() => undefined);
    engine = null;
    await spawner?.stop().catch(() => undefined);
    spawner = null;
  }, 30_000);

  it('S1: the core says who it is, the app accepts it, and lists its methods', async () => {
    const version = await (spawner as EngineTestClient).call<unknown>('system.version');
    const verdict = checkEngineIdentity(CORE_PROFILE, version, { packaged: false, allowLabCore: build === 'lab' });
    expect(verdict).toMatchObject({ ok: true });
    const methods = await (spawner as EngineTestClient).call<unknown>('system.methods');
    const caps = capabilitiesFromMethods(methods, 'core');
    expect(caps).not.toBeNull();
  });

  it('S2: project.new makes a writable package the app reads', async () => {
    const opened = parseOpenReply('project.new', await (engine as EngineClient).coreProjectNew(pkg, 'S8 Tier'));
    expect(opened).toMatchObject({ ok: true, data: { mode: 'readWrite' } });
    expect(fs.existsSync(pkg)).toBe(true);
    const head = parseSnapshotHead(await (engine as EngineClient).coreProjectSnapshot());
    expect(head).toMatchObject({ ok: true, data: { readOnly: null, project: { name: 'S8 Tier' } } });
  });

  it('S4: a scene and two MIDI tracks as intents, read back through the S3 parser', async () => {
    const scene = { buses: [], id: ids.scene, lengthBars: 4, levelDb: 0, meter: { num: 4, den: 4 }, muted: false, name: 'Verse', tracks: [] };
    const s = expectOk('scene.insert', parseSubmitReply('intent.submit', await call('intent.submit', { command: 'scene.insert', params: { deckId: 'loop-a', index: 0, clips: [], scene }, actor: ACTOR })));
    expect(s).toMatchObject({ ok: true, data: { changed: true } });
    for (const [trackId, clipId, name] of [[ids.kick, ids.kickClip, 'Kick'], [ids.snare, ids.snareClip, 'Snare']] as const) {
      const track = { busId: null, chain: [], clipId, id: trackId, kind: 'midi', levelDb: 0, muted: false, name, pan: 0, role: null, soloed: false, audioClips: [], meta: {}, data: {} };
      const t = expectOk('track.insert', parseSubmitReply('intent.submit', await call('intent.submit', { command: 'track.insert', params: { sceneId: ids.scene, index: 0, track, clip: { id: clipId, notes: [] } }, actor: ACTOR })));
      expect(t).toMatchObject({ ok: true, data: { changed: true } });
    }
    const doc = await snapshot();
    expect(coreTracks(doc.project).map((p) => p.track.name).sort()).toEqual(['Kick', 'Snare']);
  });

  it('S4: MIDI notes written with clip.editNotes come back through project.clips', async () => {
    const add = [
      { start: 0, dur: 480, pitch: 36, vel: 100 },
      { start: 960, dur: 480, pitch: 36, vel: 90 },
    ];
    const w = expectOk('clip.editNotes', parseSubmitReply('intent.submit', await call('intent.submit', { command: 'clip.editNotes', params: { clipId: ids.kickClip, remove: [], add }, actor: ACTOR })));
    expect(w).toMatchObject({ ok: true, data: { changed: true } });
    const clips = parseCoreClips(must('project.clips', await (engine as EngineClient).coreProjectClips([ids.kickClip])));
    expect(clips.ok).toBe(true);
    if (clips.ok) expect(clips.value[0]?.notes.map((n) => n.pitch)).toEqual([36, 36]);
  });

  it('S4: the mix (level and mute), then undo and redo of the mute', async () => {
    expectOk('mix.setLevel', parseSubmitReply('intent.submit', await call('intent.submit', { command: 'mix.setLevel', params: { strip: ids.kick, levelDb: -6 }, actor: ACTOR })));
    expectOk('mix.setMute', parseSubmitReply('intent.submit', await call('intent.submit', { command: 'mix.setMute', params: { strip: ids.snare, muted: true }, actor: ACTOR })));
    let doc = await snapshot();
    expect(findCoreTrack(doc.project, ids.kick)?.track.levelDb).toBe(-6);
    expect(findCoreTrack(doc.project, ids.snare)?.track.muted).toBe(true);

    const u = parseStepReply(true, await call('intent.undo', { actor: ACTOR }));
    expect(u).toMatchObject({ ok: true });
    doc = await snapshot();
    expect(findCoreTrack(doc.project, ids.snare)?.track.muted).toBe(false);
    const r = parseStepReply(false, await call('intent.redo', { actor: ACTOR }));
    expect(r).toMatchObject({ ok: true });
    doc = await snapshot();
    expect(findCoreTrack(doc.project, ids.snare)?.track.muted).toBe(true);
  });

  it("S4: track.move exactly as the app's track_reorder sends it (S-509 F1: busId null for a track outside a bus)", async () => {
    // core-tool-handlers.ts trackReorder: `{trackId, sceneId, index, busId: t.busId ?? null}`. The key is required
    // (command.rs `o.opt_uuid("busId")`): the pre-F1 shape without it was refused INVALID_PARAMS /busId.
    const r = await call('intent.submit', { command: 'track.move', params: { trackId: ids.snare, sceneId: ids.scene, index: 0, busId: null }, actor: ACTOR });
    expectOk('track.move (the app shape)', parseSubmitReply('intent.submit', r));
    const absent = await call('intent.submit', { command: 'track.move', params: { trackId: ids.snare, sceneId: ids.scene, index: 0 }, actor: ACTOR });
    expect(absent).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
  });

  it('S-504: a batch with a client batch id, re-sent unchanged, lands once', async () => {
    const before = await snapshot();
    if (!before.openEpoch) {
      // A core before D31 track B sends no openEpoch and knows no batch ids: nothing to prove here.
      console.warn('[core tier] this core sends no openEpoch (before D31 track B): the batch-id re-send is not checked');
      return;
    }
    const intents = [
      { command: 'track.move', params: { trackId: ids.kick, sceneId: ids.scene, index: 0, busId: null } },
      { command: 'track.move', params: { trackId: ids.snare, sceneId: ids.scene, index: 1, busId: null } },
    ];
    const built = buildIntentBatchRequest(intents, { actor: ACTOR }, { batchId: `s509-${randomUUID()}`, firstBaseSeq: before.seq, firstBaseEpoch: before.openEpoch });
    if (!built.ok) throw new Error(built.error);
    const first = expectOk('intent.batch', parseSubmitReply('intent.batch', await call('intent.submit', built.request)));
    const again = expectOk('intent.batch re-sent', parseSubmitReply('intent.batch', await call('intent.submit', built.request)));
    expect(again).toMatchObject({ ok: true, data: { replayed: true } });
    if (first.ok && again.ok) expect(again.data.seq).toBe(first.data.seq);
    const log = parseLogReply(await call('intent.log', { fromSeq: before.seq + 1, limit: 50 }));
    expect(log.ok).toBe(true);
    if (log.ok) expect(log.data.entries.filter((e) => e.command === 'intent.batch')).toHaveLength(1);
  });

  it('S6: panel data (entity.putData) is stored and read back', async () => {
    const put = expectOk('entity.putData', parsePutDataReply(await call('entity.putData', { target: { kind: 'project' }, key: 'sas-s8-proof/state', value: { n: 1 }, undo: false, actor: 'plugin:sas-s8-proof' })));
    expect(put).toMatchObject({ ok: true });
    const got = expectOk('entity.getData', await call('entity.getData', { target: { kind: 'project' }, keys: ['sas-s8-proof/state'] }));
    expect(JSON.stringify(got.ok ? got.data : null)).toContain('"n":1');
  });

  it('S2: save, close and reopen keep every change', async () => {
    expect(parseSaveReply(await (engine as EngineClient).coreProjectSave())).toMatchObject({ ok: true });
    // S-871: parseCloseReply always returns a record now. A close right after a save is clean: not refused, no
    // refusal code, nothing failed, nothing reported unsaved, and never `saved: false` (the core e57c3a1a answers a
    // bare `{success: true}` here, so `saved` and `unsavedCount` read null).
    const closed = parseCloseReply(await (engine as EngineClient).coreProjectClose());
    if (!closed.ok) throw new Error(`project.close: ${JSON.stringify(closed)}`);
    expect(closed.data).toMatchObject({ refused: false, code: null, path: null, failed: null });
    const closeData = closed.data as CoreCloseReply;
    expect(closeData.saved).not.toBe(false);
    expect([null, 0]).toContain(closeData.unsavedCount);
    const reopened = parseOpenReply('project.open', await (engine as EngineClient).coreProjectOpen(pkg));
    expect(reopened).toMatchObject({ ok: true, data: { mode: 'readWrite' } });
    const doc = await snapshot();
    expect(coreTracks(doc.project).map((p) => p.track.name).sort()).toEqual(['Kick', 'Snare']);
    expect(findCoreTrack(doc.project, ids.kick)?.track.levelDb).toBe(-6);
    expect(findCoreTrack(doc.project, ids.snare)?.track.muted).toBe(true);
    const clips = parseCoreClips(must('project.clips', await (engine as EngineClient).coreProjectClips([ids.kickClip])));
    if (clips.ok) expect(clips.value[0]?.notes).toHaveLength(2);
    else throw new Error(`clips: ${clips.why}`);
  });

  it("the core's own guard: a package in the live tree is refused BY THE GUARD, and a lab core refuses the live port", async () => {
    // A path string only: nothing at it exists, and the core refuses it by rule before any I/O (sas-guard path.rs).
    const live = path.join(os.userInfo().homedir, 'sas-platform', 'S8 Refused.sasproject');
    const r = await (engine as EngineClient).coreProjectOpen(live);
    expect(r.ok).toBe(false);
    if (build === 'lab') {
      // S7: the refusal must be the guard's (GuardError::LivePath "live path: ..."), not a mere "not found".
      expect(`${r.errorCode ?? ''} ${r.error ?? ''}`).toMatch(/live path/i);
      const p = spawnSync(CORE_BIN, ['--port', '9998', '--use-dummy-device', ...(LAB_ROOT ? ['--lab-root', LAB_ROOT] : []), '--check-only'], { encoding: 'utf8', timeout: 10_000 });
      expect(p.status).toBe(78);
      expect(p.stderr).toMatch(/live port/);
    }
  });
});
