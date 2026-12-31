/**
 * S-522: the Rust core's arrangement transport, D9 stem registration, render job and output pair, as
 * sas-engine-core `parity-2` 3e6c031 serves them (`crates/core/src/arr_play.rs`, `arr_render.rs`, `render.rs`
 * `reg_job`, `media.rs` `parse_register` / `check_target`, `output.rs`, `fea4556` audio.testTone), over the document
 * the S3 store holds. Simplified where the app cannot tell: every layer of every scene is planned once, in scene
 * order; a stem is fresh until {@link FakeCoreTransport.touch} moves its layer's basis.
 *
 * Shapes kept exact:
 *   - `arrangement.getState`: `built`, `planId: "arr:<head>"`, `arrangementId`, `tracks[] {trackKey: "<scene>|<track>",
 *     busKey, sceneKey, clips, missingStem, stemFresh, ...}` (the layers with a stem), `missingStems[] {trackKey,
 *     stemPath: null, role: "loop"}` (the others), `loopRange {startFrame: 0, endFrame} | null`, `renderLock {held,
 *     holders, kinds}`, `owner`, `stemsLoading`.
 *   - refusals as the bridge delivers them (`{ok: false, errorCode, error}`): `ARRANGEMENT_EMPTY` (nothing cued, no
 *     id), `ARRANGEMENT_AT_END`, `ARRANGEMENT_RENDER_LOCKED`, `UNSUPPORTED` (a loop start after frame 0, an output
 *     not the pair), `INVALID_PARAMS` (a loop past the end, a register that is not the layer's own render),
 *     `NOT_AVAILABLE` (the device reads and routes on a real device: {@link FakeCoreTransport.halDevice}).
 *   - `scene.renderOnly {sceneId, options, register}` → `{success: true, outputPath, registered: {kind, sceneId,
 *     trackId, recipe, key: "", basis, path: "stems/<sha>.wav"}}`.
 *   - `arrangement.renderStart {outputs[]}` → `{jobId: "arr-render-N", outputs}`; `renderStatus` answers `running`
 *     {@link FakeCoreTransport.runningPolls} times, then `{status: "done", results[]}`.
 * Nothing opens a socket or touches the disk.
 */

import { asArrangementId, seedDoc } from '@signalsandsorcery/arranger-contract';
import type { ArrangementDocClient } from '../../../../audio-engine/arrangement-doc-client';
import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import type { ArrangementLoopRange, ArrangementRenderParams } from '../../../../audio-engine/arrangement-types';
import type { PerformanceDeckRenderOptions } from '../../../../audio-engine/engine-client';
import type { SceneRenderRegister } from '../../../../audio-engine/engine-mixins/performance-render';
import type { CoreTransportEngine } from '../../core-arrangement-transport';
import { coreSceneCatalog } from '../../core-arrangement-doc';
import { coreScenes, type CoreDocument } from '../../core-document';
import { activeCoreDocument } from '../../core-document-runtime';

type Json = Record<string, unknown>;

export const PAIR = { id: 'out_8cf144fe', name: 'Output 1 + 2' };
const RATE = 48_000;

function fail(errorCode: string, error: string, details?: unknown): BridgeResult<never> {
  return { ok: false, errorCode, error, ...(details !== undefined ? { details } : {}) };
}

function ok<T>(data: T): BridgeResult<T> {
  return { ok: true, data };
}

interface Cued {
  id: string;
  loopEnd: number | null;
  running: boolean;
  seek: number;
}

export class FakeCoreTransport implements CoreTransportEngine {
  readonly calls: Array<{ method: string; params: Json }> = [];
  /** The arrangements the document lists (the core's `p.arrangements`). */
  readonly arrangements = new Set<string>();
  /** trackKey → the basis version its stem was rendered at. */
  readonly stems = new Map<string, number>();
  /** trackId → the layer's basis version now (bumped by touch). */
  private readonly basis = new Map<string, number>();
  cued: Cued | null = null;
  lockHolders = 0;
  /** `capabilities.seekRollIn` (S-632: the core seeks with rollIn); false = an older core. */
  seekRollIn = false;
  /** `capabilities.renderExcept`; false = an older engine. */
  renderExcept = false;
  /** Tracks whose row is silent in the Arranger. */
  readonly mutedRows = new Set<string>();
  /** The placed treatments the engine could not play (`treatmentsFailed`); one without `notYet` refuses a render. */
  treatmentsFailed: Json[] = [];
  /** Rendered layers that the engine has no sound for, and the cause it names; it refuses a render with them. */
  readonly causeOf = new Map<string, string>();
  /** An engine whose export reads a layer from the disk that is too long to be played. */
  exportsFromDisk = false;
  /** Layers with placed treatments: each has one more track, never fresh, as the engine reports it. */
  readonly treated = new Set<string>();
  levelStreaming = false;
  /** S-593: the hear-without switch the last setHearWithout set. */
  hearWithout = false;
  halDevice = false;
  runningPolls = 1;
  /** Optional scratch-only materialization supplied by export tests; no I/O by default. */
  onOutputWritten: ((outputPath: string) => void) | null = null;
  /** The next scene.renderOnly of this track answers `{success: false}`. */
  failRenderOf: string | null = null;
  /** How many more state reads say that the layers' files are still being loaded. */
/** A hit that plays only where it is placed: no track of the plan as long as the engine still loads. */
  placedAlone: string | null = null;
  loadingReads = 0;
  /** How long the last layer rings on after the last section: the engine's own length goes on to its end. */
  ringFrames = 0;
  /** Where the last section ends, as a newer engine says it by itself. */
  saysSongFrames: number | null = null;
  /** Every registered render fails (`{success: false}`). */
  failAllRenders = false;
  /** The next render of this track succeeds but is not registered (`registered: null, registerError`, render.rs). */
  registerErrorOf: string | null = null;
  /** renderStatus answers a refusal (the job is lost). */
  renderStatusFails = false;
  /** Runs after each registered render (another writer moving the document mid-job). */
  afterRender: (() => Promise<void>) | null = null;
  /**
   * S-533: trackId → the `pluginNotices` its registered renders answer (render.rs `Outcome.plugin_notices`: the
   * Externals the render's plugin host could not resolve); absent from the reply when none, as the core sends it.
   */
  readonly pluginNoticesOf = new Map<string, Json[]>();
  private jobs = 0;
  private readonly jobPolls = new Map<string, { left: number; outputs: Array<{ path: string }>; cancelled: boolean }>();

  constructor(private readonly doc: () => CoreDocument | null) {}

  /** A sound edit of the layer: its stem's basis moves (stale). */
  touch(trackId: string): void {
    this.basis.set(trackId, (this.basis.get(trackId) ?? 0) + 1);
  }

  private layers(): Array<{ sceneId: string; trackId: string; busId: string | null; frames: number }> {
    const d = this.doc();
    if (!d) return [];
    const out: Array<{ sceneId: string; trackId: string; busId: string | null; frames: number }> = [];
    for (const { scene } of coreScenes(d.project)) {
      const qnPerBar = (scene.meter.num * 4) / scene.meter.den;
      const frames = Math.round((scene.lengthBars * qnPerBar * 60 * RATE) / d.project.tempo);
      for (const t of scene.tracks) out.push({ sceneId: scene.id, trackId: t.id, busId: t.busId, frames });
    }
    return out;
  }

  lengthFrames(): number {
    return this.songFrames() + this.ringFrames;
  }

  /** The end of the last section: every scene once, as {@link everySceneOnce} places them. */
  songFrames(): number {
    const d = this.doc();
    if (!d) return 0;
    let n = 0;
    for (const { scene } of coreScenes(d.project)) n += Math.round((scene.lengthBars * ((scene.meter.num * 4) / scene.meter.den) * 60 * RATE) / d.project.tempo);
    return n;
  }

  private cue(p: Json): BridgeResult<Cued> {
    const id = p.arrangementId;
    if (id === undefined || id === null) {
      return this.cued ? ok(this.cued) : fail('ARRANGEMENT_EMPTY', 'No arrangement is cued: name one (arrangementId)');
    }
    if (typeof id !== 'string') return fail('INVALID_PARAMS', 'arrangementId must be a string');
    if (!this.arrangements.has(id)) return fail('NOT_FOUND', `arrangement ${JSON.stringify(id)} not found`);
    if (!this.cued || this.cued.id !== id) this.cued = { id, loopEnd: null, running: false, seek: 0 };
    return ok(this.cued);
  }

  private fresh(trackKey: string, trackId: string): boolean {
    return this.stems.get(trackKey) === (this.basis.get(trackId) ?? 0);
  }

  // --- transport -------------------------------------------------------------------------------------------

  async arrangementPlay(opts: { fromSeconds?: number; arrangementId?: string }): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'arrangement.play', params: { ...opts } });
    if (this.lockHolders > 0) return fail('ARRANGEMENT_RENDER_LOCKED', 'A render lock is held; arrangement play is refused');
    const c = this.cue(opts as Json);
    if (!c.ok || !c.data) return c;
    const len = this.lengthFrames();
    const start = opts.fromSeconds !== undefined ? Math.round(Math.min(opts.fromSeconds * RATE, len)) : c.data.seek;
    if (start >= len && c.data.loopEnd === null) return fail('ARRANGEMENT_AT_END', 'The playhead is at the end of the arrangement; setPosition first');
    c.data.seek = start;
    c.data.running = true;
    return ok({ playing: true, positionSeconds: start / RATE, handoffMs: 0.1, gateWaitMs: 0, gateSettled: false, stopped: {} });
  }

  async arrangementStop(opts: { returnToStart?: boolean }): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'arrangement.stop', params: { ...opts } });
    if (this.cued) {
      this.cued.running = false;
      if (opts.returnToStart) this.cued.seek = 0;
    }
    return ok({ playing: false, positionSeconds: (this.cued?.seek ?? 0) / RATE });
  }

  async arrangementSetPosition(seconds: number, opts?: { rollIn?: boolean }): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'arrangement.setPosition', params: { seconds, ...(opts?.rollIn ? { rollIn: true } : {}) } });
    const len = this.cued ? this.lengthFrames() / RATE : 0;
    const clamped = Math.max(0, Math.min(seconds, len));
    if (this.cued) this.cued.seek = Math.round(clamped * RATE);
    return ok({ positionSeconds: clamped });
  }

  async arrangementGetPosition(): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'arrangement.getPosition', params: {} });
    if (!this.cued) return ok({ positionSeconds: 0, positionFrame: 0, playing: false, lengthSeconds: 0, lengthFrames: 0, bar: 1, beat: 1, instanceId: null, looping: false, loopDisarmed: false });
    return ok({
      positionSeconds: this.cued.seek / RATE,
      positionFrame: this.cued.seek,
      playing: this.cued.running,
      lengthSeconds: this.lengthFrames() / RATE,
      lengthFrames: this.lengthFrames(),
      bar: 1,
      beat: 1,
      instanceId: null,
      looping: this.cued.loopEnd !== null,
      loopDisarmed: false,
    });
  }

  async arrangementGetState(): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'arrangement.getState', params: {} });
    const base: Json = {
      owner: this.cued?.running ? 'arrangement' : 'composition',
      renderLock: { held: this.lockHolders > 0, holders: this.lockHolders, kinds: this.lockHolders > 0 ? ['unspecified'] : [] },
      capabilities: { seekRollIn: this.seekRollIn, ...(this.renderExcept ? { renderExcept: true } : {}) },
      ...(this.treatmentsFailed.length > 0 ? { treatmentsFailed: this.treatmentsFailed } : {}),
      deviceSampleRate: RATE,
      building: false,
    };
    if (!this.cued) {
      return ok({ ...base, built: false, planId: null, playing: false, positionSeconds: 0, lengthSeconds: 0, lengthFrames: 0, sampleRate: 0, loopRange: null, tracks: [], buses: [], scenes: [], missingStems: [] });
    }
    const tracks: Json[] = [];
    const missing: Json[] = [];
    for (const l of this.layers()) {
      const trackKey = `${l.sceneId}|${l.trackId}`;
      if (this.loadingReads > 0 && l.trackId === this.placedAlone) continue;
      if (this.stems.has(trackKey)) {
        tracks.push({ trackKey, busKey: l.busId ? `${l.sceneId}|sas-panel-${l.busId.slice(0, 4)}` : null, sceneKey: l.sceneId, muted: this.mutedRows.has(l.trackId), clips: 1, missingStem: this.causeOf.has(l.trackId), stemFresh: this.fresh(trackKey, l.trackId), faderDb: 0, pan: 0, clipGainDb: 0 });
        if (this.causeOf.has(l.trackId)) missing.push({ trackKey, stemPath: 'stems/x.wav', role: 'loop', cause: this.causeOf.get(l.trackId) });
        if (this.treated.has(l.trackId)) tracks.push({ ...tracks[tracks.length - 1], trackKey: `${trackKey}#treatments`, stemFresh: false });
      } else {
        missing.push({ trackKey, stemPath: null, role: 'loop' });
      }
    }
    return ok({
      ...base,
      built: true,
      planId: `arr:${this.stems.size}`,
      seq: this.stems.size,
      arrangementId: this.cued.id,
      playing: this.cued.running,
      positionSeconds: this.cued.seek / RATE,
      lengthSeconds: this.lengthFrames() / RATE,
      lengthFrames: this.lengthFrames(),
      ...(this.saysSongFrames === null ? {} : { songFrames: this.saysSongFrames }),
      sampleRate: RATE,
      loopRange: this.cued.loopEnd !== null ? { startFrame: 0, endFrame: this.cued.loopEnd } : null,
      tracks,
      buses: [],
      scenes: [],
      missingStems: missing,
      stemsLoading: this.loadingReads > 0 && this.loadingReads-- > 0,
      placedOverflow: [],
    });
  }

  async arrangementSetLoopRange(range: ArrangementLoopRange, arrangementId?: string): Promise<BridgeResult<unknown>> {
    const p: Json = { ...range, ...(arrangementId !== undefined ? { arrangementId } : {}) };
    this.calls.push({ method: 'arrangement.setLoopRange', params: p });
    if (arrangementId !== undefined) {
      const c = this.cue(p);
      if (!c.ok) return c;
    }
    if (!this.cued) return fail('ARRANGEMENT_EMPTY', 'Nothing is cued; play or cue an arrangement first');
    if ('clear' in range) {
      this.cued.loopEnd = null;
      return ok({ looping: false });
    }
    const len = this.lengthFrames();
    if (range.startFrame < 0 || range.endFrame <= range.startFrame || range.endFrame > len) {
      return fail('INVALID_PARAMS', 'loop range must satisfy 0 <= startFrame < endFrame <= lengthFrames');
    }
    if (range.startFrame !== 0) return fail('UNSUPPORTED', 'a loop range that starts after frame 0 is not played by the core yet (KI)');
    this.cued.loopEnd = range.endFrame;
    return ok({ looping: true, startFrame: 0, endFrame: range.endFrame, startSeconds: 0, endSeconds: range.endFrame / RATE });
  }

  /** S-593: the core's session switch `arrangement.setHearWithout {sceneGains}` (answers what it set). */
  async arrangementSetHearWithout(sceneGains: boolean): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'arrangement.setHearWithout', params: { sceneGains } });
    this.hearWithout = sceneGains;
    return ok({ sceneGains });
  }

  async arrangementSetLevelStreaming(enabled: boolean, intervalMs?: number): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'arrangement.setLevelStreaming', params: { enabled, ...(intervalMs !== undefined ? { intervalMs } : {}) } });
    this.levelStreaming = enabled;
    return ok({ enabled, intervalMs: 66 });
  }

  // --- render ----------------------------------------------------------------------------------------------

  async arrangementRenderStart(params: ArrangementRenderParams): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'arrangement.renderStart', params: params as unknown as Json });
    if (!this.cued) return fail('ARRANGEMENT_EMPTY', 'No arrangement is cued');
    if (this.cued.running) return fail('ARRANGEMENT_PLAYING', 'Stop the arrangement first');
    if (this.treatmentsFailed.some((f) => f.notYet !== true)) {
      return { ok: false, errorCode: 'TREATMENTS_FAILED', error: '1 placed treatment(s) cannot be played', details: this.treatmentsFailed } as unknown as BridgeResult<unknown>;
    }
    if (this.causeOf.size > 0 && !this.exportsFromDisk) {
      const details = this.layers().filter((l) => this.causeOf.has(l.trackId)).map((l) => ({ trackKey: `${l.sceneId}|${l.trackId}`, stemPath: 'stems/x.wav', cause: this.causeOf.get(l.trackId) }));
      return { ok: false, errorCode: 'STEMS_MISSING', error: 'In the words of the engine', details } as unknown as BridgeResult<unknown>;
    }
    const outputs = (params.outputs ?? []).map((o) => ({ path: o.path }));
    const jobId = `arr-render-${++this.jobs}`;
    this.jobPolls.set(jobId, { left: this.runningPolls, outputs, cancelled: false });
    return ok({ jobId, outputs: outputs.length, ...(this.treatmentsFailed.length > 0 ? { treatmentsFailed: this.treatmentsFailed } : {}) });
  }

  async arrangementRenderStatus(jobId: string): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'arrangement.renderStatus', params: { jobId } });
    const j = this.jobPolls.get(jobId);
    if (!j || this.renderStatusFails) return fail('JOB_NOT_FOUND', `No render job '${jobId}'`);
    if (j.cancelled) return ok({ jobId, status: 'cancelled', results: [], errorCode: 'JOB_CANCELLED', error: 'cancelled', renderMs: 1 });
    if (j.left > 0) {
      j.left -= 1;
      return ok({ jobId, status: 'running', output: 0, outputs: j.outputs.length, progress: 0.5 });
    }
    const secs = this.lengthFrames() / RATE;
    for (const output of j.outputs) this.onOutputWritten?.(output.path);
    return ok({
      jobId,
      status: 'done',
      results: j.outputs.map((o) => ({ outputPath: o.path, durationSeconds: secs, frames: secs * RATE, sampleRate: RATE, bitDepth: 32, peakDb: -6, rmsDb: -18, renderMs: 5, realtimeFactor: 100, missingSourceFiles: [] })),
      errorCode: null,
      error: null,
      renderMs: 5,
    });
  }

  async arrangementRenderCancel(jobId: string): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'arrangement.renderCancel', params: { jobId } });
    const j = this.jobPolls.get(jobId);
    if (!j) return fail('JOB_NOT_FOUND', `No render job '${jobId}'`);
    j.cancelled = true;
    return ok({ jobId, cancelling: true });
  }

  async sceneRenderOnly(sceneId: string, options?: PerformanceDeckRenderOptions, register?: SceneRenderRegister): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'scene.renderOnly', params: { sceneId, ...(options ? { options } : {}), ...(register ? { register } : {}) } });
    if (!register) return ok({ success: true, outputPath: `/cache/${sceneId}.wav` });
    const keys = Object.keys(register).sort().join(',');
    if (keys !== 'kind,recipe,sceneId,trackId') return fail('INVALID_PARAMS', `register: unknown field set ${keys}`);
    if (register.recipe === '' || register.recipe.startsWith('stems/')) return fail('INVALID_PARAMS', 'register.recipe must be 1-256 bytes, not stems/');
    if (register.sceneId !== sceneId) return fail('INVALID_PARAMS', `register.sceneId ${register.sceneId} is not the rendered scene ${sceneId}`);
    const layer = this.layers().find((l) => l.sceneId === sceneId && l.trackId === register.trackId);
    if (!layer) return fail('INVALID_PARAMS', `register.trackId ${register.trackId} is not a track of the scene`);
    if (!options?.trackIds || options.trackIds.length !== 1 || options.trackIds[0] !== register.trackId) {
      return fail('INVALID_PARAMS', 'a registered render renders its one layer: options.trackIds must be exactly [register.trackId]');
    }
    if (options.normaliseByRMS !== false || options.peakLimitEnabled !== false) {
      // The core refuses normaliseByRMS without the limiter; the app's recipe must be bit-honest (both off).
      return fail('INVALID_PARAMS', 'the app recipe must send normaliseByRMS: false and peakLimitEnabled: false');
    }
    if (this.failAllRenders || this.failRenderOf === register.trackId) {
      this.failRenderOf = null;
      return ok({ success: false, errorMessage: 'the render failed (fake)', outputPath: '' });
    }
    if (this.registerErrorOf === register.trackId) {
      this.registerErrorOf = null;
      return ok({ success: true, outputPath: '/cache/x.wav', registered: null, registerError: 'the project was closed, replaced or made read-only during the render' });
    }
    const trackKey = `${sceneId}|${register.trackId}`;
    this.stems.set(trackKey, this.basis.get(register.trackId) ?? 0);
    if (this.afterRender) await this.afterRender();
    const basis = register.trackId.replace(/-/g, '').padEnd(64, '0').slice(0, 64);
    const notices = this.pluginNoticesOf.get(register.trackId) ?? [];
    return ok({
      success: true,
      outputPath: `/cache/${sceneId}-${register.trackId}.wav`,
      registered: { ...register, key: '', basis, path: `stems/${basis}.wav` },
      ...(notices.length > 0 ? { pluginNotices: notices } : {}),
    });
  }

  // --- tone + output ---------------------------------------------------------------------------------------

  async testTone(frequency = 440, level = 0.5): Promise<{ success: boolean; trackId?: string; frequency?: number; level?: number; error?: string; errorCode?: string }> {
    this.calls.push({ method: 'audio.testTone', params: { frequency, level } });
    return { success: true, trackId: 'preview', frequency, level };
  }

  async listAudioDevices(): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'audio.listDevices', params: {} });
    if (this.halDevice) return fail('NOT_AVAILABLE', 'device reads are not available on a real device until T5');
    return ok({ devices: [{ ...PAIR, isDefault: true, isEnabled: true }] });
  }

  async getCurrentAudioDevice(): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'audio.getCurrentDevice', params: {} });
    if (this.halDevice) return fail('NOT_AVAILABLE', 'device reads are not available on a real device until T5');
    return ok({ ...PAIR, isDefault: true, isEnabled: true });
  }

  async setAudioOutputDevice(deviceId: string): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'audio.setOutputDevice', params: { deviceId } });
    if (this.halDevice) return fail('NOT_AVAILABLE', 'device reads are not available on a real device until T5');
    return ok(deviceId === PAIR.id ? { success: true, device: { ...PAIR } } : { success: false, error: 'Device not found' });
  }

  async setTrackOutputDevice(trackId: string, deviceId: string): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'track.setOutputDevice', params: { trackId, deviceId } });
    if (this.halDevice) return fail('NOT_AVAILABLE', 'device reads are not available on a real device until T5');
    if (!this.layers().some((l) => l.trackId === trackId)) return ok({ success: false });
    if (deviceId === PAIR.id) return ok({ success: true });
    return fail('UNSUPPORTED', `The core plays on one output pair; routing to another output is not supported (a track to ${JSON.stringify(deviceId)})`, { deviceId });
  }

  methods(): string[] {
    return this.calls.map((c) => c.method);
  }
}

/** The arrangement's document as "Start arrangement" makes it: every scene of the open project once. For `_setCoreArrangementClientForTests`. */
export async function everySceneOnce(): Promise<ArrangementDocClient> {
  const getDoc = async (arrangementId: string): Promise<BridgeResult<unknown>> => {
    const doc = activeCoreDocument()?.doc;
    if (!doc) return fail('NO_PROJECT', 'no project');
    return ok({ doc: seedDoc(coreSceneCatalog(doc.project), null, { arrangementId: asArrangementId(arrangementId), projectId: 'p', name: 'Arrangement' }), seq: 1, undoTop: null });
  };
  return { getDoc, knownUndoTop: () => null } as unknown as ArrangementDocClient;
}
