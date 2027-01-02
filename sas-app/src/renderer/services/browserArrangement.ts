/** Web adapter for the local pane's arrangement IPC contract. */
import {
  applyOps, asArrangementId, asSceneId, asTrackId, lowerLiteral, planGeometry, seedDoc, validateDoc,
  type ArrangementClipboard, type ArrangementDoc, type Op, type SceneCatalog,
} from '@signalsandsorcery/arranger-contract';
import { planAssignTakes, plannedStatus } from '../../shared/arrangement/assign-takes';
import { freezePlayRefusal } from '../../shared/freeze/freeze-operation-state';
import type {
  ArrangementClipboardChangedEvent, ArrangementDocChangedEvent, ArrangementEditResult, ArrangementExportContext,
  ArrangementEngineStateEvent, ArrangementIpcReply, ArrangementLevelsEvent, ArrangementModeChangedEvent,
  ArrangementPeaksReply, ArrangementPeaksRequest, ArrangementPlaybackEventPayload, ArrangementPlayheadSample, ArrangementStemsStatusEvent, ArrangementUndoState, ArrangementViewState,
} from '../../shared/types/arrangement-editor.types';
import type { AssignTakesOutcome, AssignTakesRequest } from '../../shared/types/assign-takes.types';
import type { KickLevelsOutcome, KickLevelsRequest } from '../../shared/types/kick-levels.types';
import { clampSceneBars } from '../../shared/utils/bars-clamp';
import { safeEngineBpm } from '../../shared/utils/bpm-clamp';
import { toErrorMessage } from '../../shared/utils/error-message';
import { toPanelBus } from '../../shared/sasplay/panel-bus';
import { DEFAULT_TIME_SIGNATURE, formatMeter, tryParseTimeSignature } from '../../shared/utils/time-signature';
import { loopSpan, OtherTimeline, playArrangement, RanLate, type ArrangementPlayback } from './browserArrangementPlayback';
import type { BrowserAudioEngine } from './browserAudioEngine';
import { outputDelay } from './browserFade';
import { LanePeaksCache } from './browserLanePeaks';
import { layerSource } from './browserLayerSound';
import { getBrowserPluginStateStore } from './browserPluginState';
import { loadProjectState, saveProjectState, type BrowserProjectState } from './browserProjectPersistence';
import type { BrowserProjectSession } from './browserProjectSession';
import { matchScenes, type SceneLevelWrite } from './browserSceneMatch';
import { BrowserSongExport, type SongExportAnswer } from './browserSongExport';
import { fxDelays } from './browserSongMix';
import { BrowserSongPublish, type PublishHost } from './browserSongPublish';

type Reply<T> = ArrangementIpcReply<T>;
type Failure = Extract<Reply<never>, { ok: false }>;
type Entry = { before: ArrangementDoc; after: ArrangementDoc; label: string };
interface ArrangementHost {
  songName(): string | undefined;
  /** Sets scenes' levels as one undo step. */
  setSceneLevels(levels: readonly SceneLevelWrite[], label: string): Promise<{ success: boolean; error?: string }>;
  /** The account, for publishing. */
  account: Pick<PublishHost, 'signedIn' | 'request' | 'origin'>;
}
type ArrangementLoop = NonNullable<ArrangementViewState['loop']>;
interface Events {
  'arrangement:mode-changed': ArrangementModeChangedEvent;
  'arrangement:doc-changed': ArrangementDocChangedEvent;
  'arrangement:clipboard-changed': ArrangementClipboardChangedEvent;
  'arrangement:playback-event': ArrangementPlaybackEventPayload;
  'arrangement:stems-status': ArrangementStemsStatusEvent;
  'engine:arrangementLevels': ArrangementLevelsEvent;
  'engine:arrangementStateChanged': ArrangementEngineStateEvent;
  'engine:arrangementEnded': Record<string, unknown>;
  'engine:playbackOwnerChanged': Record<string, unknown>;
}

function fail(error: string, errorCode?: string): Failure {
  return { ok: false, error, errorCode };
}

function ok<T>(data: T): Reply<T> {
  return { ok: true, data };
}

function cancelled(): Failure {
  // Match the native Play result. A Stop, edit, or switch won the race, so
  // this should be a notice in the pane rather than a failed audio engine.
  const message = 'Arrangement playback was cancelled before it started.';
  return { ...fail(message, 'PLAY_CANCELLED'), userMessage: message };
}

function unavailable(feature: string) {
  return async (): Promise<Failure & { success: false; unsupported: true }> =>
    ({ ...fail(`${feature} is only available in the desktop app.`, 'UNSUPPORTED'), success: false, unsupported: true });
}

/** The project's scenes and tracks as the arrangement names them. */
export function catalogOf(project: BrowserProjectState): SceneCatalog {
  const store = getBrowserPluginStateStore();
  const scenes = Object.values(project.scenes).map((scene, index) => {
    const meter = tryParseTimeSignature(scene.timeSignature);
    return {
      id: asSceneId(scene.id), name: scene.name || `Scene ${index + 1}`,
      loopBars: clampSceneBars(scene.bars), meter: meter ? formatMeter(meter) : DEFAULT_TIME_SIGNATURE,
    };
  });
  const tracks = scenes.flatMap(scene => store.listSceneTracks(scene.id).map(track => ({
    id: asTrackId(track.id), homeSceneId: scene.id, name: track.name, panelId: track.pluginId, role: track.role,
    altGroupId: track.altGroupId, altOrder: track.altGroupOrder,
  })));
  return { scenes, tracks };
}

/** All that the song's sound is made from, but what `setLevels` moves while it plays, and the arrangement itself. */
function soundOf({ scenes }: BrowserProjectState): string {
  const tracks = getBrowserPluginStateStore().listAllTracks();
  return JSON.stringify([
    Object.values(scenes).map(({ id, bars, timeSignature, panelBuses, animations }) => [
      id, bars, timeSignature, animations, fxDelays(panelBuses, tracks.filter((track) => track.sceneId === id)),
      Object.entries(panelBuses ?? {}).map(([bus, raw]) => { const { duck, motion } = toPanelBus(raw); return [bus, duck, motion]; }),
    ]),
    tracks.map((track) => [track.id, track.sceneId, track.pluginId, track.role, layerSource(track), track.meta?.volumeLane]),
  ]);
}

/** A change is heard this long after it, with those that came meanwhile, and a try that came too late is made again as often. */
const [RENEW_MS, RENEW_TRIES] = [150, 3];
/** So many earlier makings of the song may ring at once. */
const MOST_LEFT = 4;

export function copyArrangement(doc: ArrangementDoc, projectId: string, name?: string): ArrangementDoc {
  const isAuto = String(doc.id).startsWith('auto-');
  if (!isAuto) {
    return { ...doc, projectId, id: asArrangementId(crypto.randomUUID()) };
  }
  const nextId = `auto-${projectId}`;
  const oldPrefix = `${String(doc.id)}:`;
  const nextPrefix = `${nextId}:`;
  const remap = <T extends string>(key: T): T =>
    (key.startsWith(oldPrefix) ? `${nextPrefix}${key.slice(oldPrefix.length)}` : key) as T;
  const instances = Object.fromEntries(
    Object.entries(doc.instances).map(([k, inst]) => {
      const id = remap(k as typeof inst.id);
      return [id, { ...inst, id, variantId: remap(inst.variantId) }];
    }),
  ) as ArrangementDoc['instances'];
  const variants = Object.fromEntries(
    Object.entries(doc.variants).map(([k, variant]) => {
      const id = remap(k as typeof variant.id);
      return [id, { ...variant, id }];
    }),
  ) as ArrangementDoc['variants'];
  return {
    ...doc,
    projectId,
    id: asArrangementId(nextId),
    ...(name ? { name } : {}),
    instances,
    variants,
  };
}

class BrowserArrangement {
  private readonly events = new EventTarget();
  private readonly past: Entry[] = [];
  private readonly future: Entry[] = [];
  /** What was copied, for the song it names tracks and sections of: another song reads it as empty, as on Desktop. */
  private copied: { projectId: string; clipboard: ArrangementClipboard } | null = null;
  private projectId: string | undefined;
  private arrangeMode = false;
  /** The loop on the ruler of each arrangement, for as long as the page is open. Playback state: never in the song or its history. */
  private readonly loops = new Map<string, ArrangementLoop>();
  private withoutLevels = false;
  private player: ArrangementPlayback | null = null;
  /** The one that ended last: its effects may still ring. */
  private ended: ArrangementPlayback | null = null;
  /** Those that a changed song took over from: their notes and effects may still ring. */
  private readonly left = new Set<ArrangementPlayback>();
  /** What the player's sound was made from. */
  private sound = '';
  private renewing: AbortController | null = null;
  private renewTimer?: ReturnType<typeof setTimeout>;
  private pending?: AbortController;
  private seconds = 0;
  private streaming = false;
  private readonly lanes = new LanePeaksCache(undefined, () => this.engine.soundRate());
  private meterTimer?: ReturnType<typeof setInterval>;
  private startTimer?: ReturnType<typeof setTimeout>;
  /** The delay that the line was told last. */
  private delay = 0;

  constructor(
    private readonly session: BrowserProjectSession, private readonly engine: BrowserAudioEngine,
    private readonly host: ArrangementHost,
  ) {
    // The system took the audio away: the song waits where it was, and no tail comes out later, when the audio is back.
    engine.setArranger({
      plays: () => this.plays(),
      starts: () => !!this.pending,
      cut: () => { this.halt(false); this.cutTail(); },
    });
    this.publishing = new BrowserSongPublish({
      ...host.account,
      read: async () => {
        await session.settled();
        const read = this.read();
        if (!read.ok) return read;
        if (!read.data.arrangement) return fail('Start an arrangement first.', 'NO_ARRANGEMENT');
        return ok({ project: read.data, catalog: catalogOf(read.data), bpm: safeEngineBpm(read.data.bpm, engine.getState().bpm), name: host.songName() ?? 'Song' });
      },
    });
    // Notes or a sound changed in Compose: refresh auto-arrangement so Web/Mobile Transitions & Minstrel stay live.
    session.afterEdit = () => {
      const projectId = this.activeProject();
      const read = this.read(projectId);
      this.emit('arrangement:stems-status', {
        projectId, layers: [], staleCount: 0, renderingCount: 0, upToDate: false, rendering: false,
      });
      if (read.ok) {
        const docId = read.data.arrangement?.id ?? `auto-${projectId}`;
        this.emit('arrangement:playback-event', {
          type: 'built',
          projectId,
          arrangementId: docId,
          planId: docId,
        });
      }
      this.changed();
    };
    session.afterStep = () => this.setLevels();
  }

  private activeProject(): string { return this.session.id(); }

  cancelPreparation(): void { this.pending?.abort(); }

  on<T>(channel: string, callback: (payload: T) => void): () => void {
    const handle = (event: Event): void => {
      if (event instanceof CustomEvent) callback(event.detail);
    };
    this.events.addEventListener(channel, handle);
    return () => this.events.removeEventListener(channel, handle);
  }

  private emit<K extends keyof Events>(channel: K, detail: Events[K]): void {
    this.events.dispatchEvent(new CustomEvent(channel, { detail }));
  }

  reset(): void {
    this.halt(true);
    this.cutTail();
    this.projectId = undefined;
    this.past.length = this.future.length = 0;
    this.lanes.clear();
    this.songExport.cancel();
    if (this.arrangeMode) this.mode(false);
  }

  private read(expected?: string): Reply<BrowserProjectState> {
    try { this.session.assertCurrent(); }
    catch (error) { return fail(toErrorMessage(error), 'PROJECT_MISMATCH'); }
    const id = this.activeProject();
    if (expected && expected !== id) return fail('The project is still switching.', 'PROJECT_MISMATCH');
    if (id !== this.projectId) {
      this.reset();
      this.projectId = id;
    }
    const state = loadProjectState(id);
    if (state.arrangement && (state.arrangement.projectId !== id || validateDoc(state.arrangement).length)) {
      return fail('The saved arrangement is invalid for this project.', 'INVALID_ARRANGEMENT');
    }
    return this.ensureAutoArrangement(state);
  }

  /**
   * On Web/Mobile Lab the full timeline Arranger lives on Desktop, so projects without a custom saved arrangement
   * automatically track their Compose scenes in order (`auto-<projectId>`). That lets users go straight from
   * Scenes -> Transitions -> Publish / Export .sasplay for Minstrel without manually managing a timeline.
   */
  private ensureAutoArrangement(state: BrowserProjectState): Reply<BrowserProjectState> {
    const catalog = catalogOf(state);
    const autoId = `auto-${state.projectId}`;
    const existing = state.arrangement;
    let hasOrphanedRefs = false;
    if (existing) {
      try {
        const trackSceneById = new Map(catalog.tracks.map((t) => [String(t.id), String(t.homeSceneId)]));
        const geo = planGeometry(lowerLiteral(existing, catalog), catalog, { bpm: 60, sampleRate: 48_000 });
        hasOrphanedRefs = geo.layers.some(
          (layer) => !layer.trackId || trackSceneById.get(String(layer.trackId)) !== String(layer.sceneId),
        );
      } catch {
        hasOrphanedRefs = true;
      }
    }
    // Prior copyArrangement() stamped a v4 UUID when rehoming/Save-As copied an auto-<oldId> arrangement.
    // Heal unedited v4-UUID copies and any arrangement referencing deleted Compose tracks/scenes, while keeping explicit custom arrangements intact.
    const isLegacyCopiedAuto = Boolean(
      existing && state.arrangementEdited !== true && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(existing.id)),
    );
    if (
      existing
      && !hasOrphanedRefs
      && !isLegacyCopiedAuto
      && (existing.id !== autoId || state.arrangementEdited === true || this.past.length > 0)
    ) {
      return ok(state);
    }
    if (catalog.scenes.length === 0) {
      if (!existing) return ok(state);
      const next: BrowserProjectState = { ...state, arrangement: undefined, arrangementEdited: undefined };
      const saved = saveProjectState(next);
      if (!saved.success) return fail(saved.error ?? 'Could not save the arrangement.');
      return ok(next);
    }
    try {
      const wanted = seedDoc(catalog, null, {
        projectId: state.projectId,
        arrangementId: asArrangementId(autoId),
        name: this.host.songName() || 'Song',
      });
      if (existing && !hasOrphanedRefs && JSON.stringify(existing) === JSON.stringify(wanted)) {
        return ok(state);
      }
      const next: BrowserProjectState = {
        ...state,
        arrangement: wanted,
        ...(hasOrphanedRefs ? { arrangementEdited: undefined } : {}),
      };
      const saved = saveProjectState(next);
      if (!saved.success) return fail(saved.error ?? 'Could not save the arrangement.');
      return ok(next);
    } catch (error) {
      return fail(toErrorMessage(error));
    }
  }

  private history(): ArrangementUndoState {
    return {
      canUndo: !!this.past.length, canRedo: !!this.future.length,
      undoLabel: this.past.at(-1)?.label ?? null, redoLabel: this.future.at(-1)?.label ?? null,
    };
  }

  async getView(expected?: string): Promise<Reply<ArrangementViewState>> {
    const read = this.read(expected);
    if (!read.ok) return read;
    const state = read.data;
    const doc = state.arrangement ?? null;
    const engine = this.engine.getState();
    return ok({
      projectId: state.projectId, catalog: catalogOf(state), doc,
      arrangements: doc ? [{
        id: doc.id, name: doc.name, instanceCount: Object.keys(doc.instances).length, updatedAt: state.updatedAt,
      }] : [],
      selectedId: doc?.id ?? null, undo: this.history(), newLayers: [], buildProgress: null,
      // The Web renderer prepares transient stems on Play. No desktop stem cache exists.
      stems: {}, stemCounts: { total: 0, stale: 0, rendering: 0, busy: false, upToDate: false },
      arrangeMode: this.arrangeMode, built: !!doc, playing: !!this.player,
      owner: this.player ? 'arrangement' : engine.playing ? 'composition' : null,
      positionSeconds: this.position(), latencySeconds: outputDelay(this.engine.contextNow()), bpm: safeEngineBpm(state.bpm, engine.bpm),
      loopInstanceId: null, rowMuteLive: true, ...(doc ? { loop: this.loopOf(state, doc) } : {}),
    });
  }

  /** The song's length in quarter notes. */
  private lengthOf(state: BrowserProjectState, doc: ArrangementDoc): number {
    const catalog = catalogOf(state);
    return planGeometry(lowerLiteral(doc, catalog), catalog, { bpm: 60, sampleRate: 48_000 }).totalBeats;
  }

  /** The loop as the ruler shows it: the one that was set, else the whole song, switched off. */
  private loopOf(state: BrowserProjectState, doc: ArrangementDoc): ArrangementLoop {
    const whole = this.lengthOf(state, doc);
    const set = this.loops.get(doc.id);
    // Sections were taken away: the loop ends with the song, and one that lay behind its end is over.
    if (set && set.startBeat < whole) return { ...set, endBeat: Math.min(set.endBeat, whole) };
    return { startBeat: 0, endBeat: whole, enabled: false };
  }

  /** Marks, moves or switches the loop on the ruler. While the song plays, it goes on from where it is with the new loop. */
  async setLoopRange(loop: ArrangementLoop): Promise<Reply<ArrangementViewState>> {
    const read = this.read();
    if (!read.ok) return read;
    const doc = read.data.arrangement;
    if (!doc) return fail('Start an arrangement first.', 'NO_ARRANGEMENT');
    const [startBeat, endBeat] = [Math.max(0, Number(loop?.startBeat)), Number(loop?.endBeat)];
    const enabled = loop?.enabled === true;
    if (!Number.isFinite(startBeat) || !Number.isFinite(endBeat) || !loopSpan({ startBeat, endBeat }, 60, 48_000, this.lengthOf(read.data, doc) * 48_000)) {
      return fail('The loop must end after it starts, inside the arrangement.', 'INVALID_PARAMS');
    }
    const before = this.loopOf(read.data, doc);
    this.loops.set(doc.id, { startBeat, endBeat, enabled });
    if ((this.player || this.pending) && (enabled || before.enabled)) {
      const played = await this.play(this.position());
      // Another press took over while the sound was made again: that one has its own answer.
      if (!played.ok && played.errorCode !== 'PLAY_CANCELLED') return played;
    }
    return this.getView();
  }

  private mode(arrangeMode: boolean): void {
    this.arrangeMode = arrangeMode;
    this.emit('arrangement:mode-changed', { arrangeMode, projectId: arrangeMode ? this.activeProject() : null });
  }

  async enterMode(expected?: string): Promise<Reply<ArrangementViewState>> {
    const read = this.read(expected);
    if (!read.ok) return read;
    const state = read.data;
    const projectId = state.projectId;
    let doc = state.arrangement;
    if (!doc) {
      if (!Object.keys(state.scenes).length) return fail('Create a scene before starting an arrangement.');
      try {
        doc = seedDoc(catalogOf(state), null, { projectId, arrangementId: asArrangementId(crypto.randomUUID()) });
      } catch (error) {
        return fail(toErrorMessage(error));
      }
      const saved = await this.session.write(() => {
        const latest = loadProjectState(projectId);
        if (latest.arrangement) return { success: false, error: 'The arrangement already exists. Reopen it.' };
        return saveProjectState({ ...latest, arrangement: doc });
      }).catch(error => ({ success: false, error: toErrorMessage(error) }));
      if (!saved.success) return fail(saved.error ?? 'Could not save the arrangement.');
    }
    this.engine.stop();
    this.mode(true);
    this.emit('arrangement:playback-event', { type: 'built', projectId, arrangementId: doc.id, planId: doc.id });
    return this.getView(projectId);
  }

  async leaveMode(): Promise<Reply<ArrangementViewState>> {
    this.halt(false);
    this.mode(false);
    return this.getView();
  }

  // A batch is one history entry. Nothing advances or reaches the pane until
  // the whole document is durably accepted by the project store.
  private edit(id: string, kind: 'edit' | 'undo' | 'redo', ops: Op[] = [], label = ''): Reply<ArrangementEditResult> {
    const read = this.read();
    if (!read.ok) return read;
    const state = read.data;
    const current = state.arrangement;
    if (!current || current.id !== id) return fail('This project has no such arrangement.', 'NO_ARRANGEMENT');
    const catalog = catalogOf(state);
    let doc: ArrangementDoc;
    let dropped: ArrangementEditResult['dropped'] = [];
    if (kind === 'edit') {
      if (!Array.isArray(ops) || ops.some(op => !op || op.op === 'create_arrangement' || op.op === 'delete_arrangement')) {
        return fail('Invalid arrangement edit.');
      }
      const result = applyOps(current, ops, { catalog });
      dropped = result.dropped.map(d => ({ op: d.op.op, reason: d.reason, detail: d.detail }));
      if (!result.doc || !result.applied.length) return ok({ ok: false, doc: current, undo: this.history(), dropped });
      doc = result.doc;
    } else {
      const entry = (kind === 'undo' ? this.past : this.future).at(-1);
      if (!entry) return ok({ ok: false, doc: current, undo: this.history(), dropped });
      const expected = kind === 'undo' ? entry.after : entry.before;
      if (JSON.stringify(expected) !== JSON.stringify(current)) return fail('The arrangement changed. Reload before editing.');
      doc = kind === 'undo' ? entry.before : entry.after;
      label = entry.label;
    }
    const saved = saveProjectState({ ...state, arrangement: doc, arrangementEdited: true });
    if (!saved.success) return fail(saved.error ?? 'Could not save the arrangement.');
    if (kind === 'edit') {
      this.past.push({ before: current, after: structuredClone(doc), label });
      if (this.past.length > 50) this.past.shift();
      this.future.length = 0;
    } else if (kind === 'undo') this.future.push(this.past.pop()!);
    else this.past.push(this.future.pop()!);

    if (this.player && kind === 'edit' && ops.every(op => op.op === 'set_track_mute' || op.op === 'set_track_solo')) {
      this.player.mix(new Set(lowerLiteral(doc, catalog).silentStems));
    } else this.halt(false);
    const undo = this.history();
    this.emit('arrangement:doc-changed', {
      projectId: state.projectId, arrangementId: id, source: kind, doc: structuredClone(doc), undo,
    });
    return ok({ ok: true, doc: structuredClone(doc), undo, dropped, label });
  }

  async applyOps(id: string, ops: Op[], label: string): Promise<Reply<ArrangementEditResult>> {
    return this.session.write(() => this.edit(id, 'edit', ops, label)).catch(error => fail(toErrorMessage(error)));
  }

  async undo(id: string): Promise<Reply<ArrangementEditResult>> {
    return this.session.write(() => this.edit(id, 'undo')).catch(error => fail(toErrorMessage(error)));
  }
  async redo(id: string): Promise<Reply<ArrangementEditResult>> {
    return this.session.write(() => this.edit(id, 'redo')).catch(error => fail(toErrorMessage(error)));
  }

  /** "Takes in order", or one section's take: one undo step. */
  async assignTakes(req: AssignTakesRequest = {}): Promise<Reply<AssignTakesOutcome>> {
    return this.session.write((): Reply<AssignTakesOutcome> => {
      const read = this.read();
      if (!read.ok) return read;
      const doc = read.data.arrangement;
      if (!doc) return fail('Start an arrangement first.', 'NO_ARRANGEMENT');
      const plan = planAssignTakes(doc, catalogOf(read.data), req);
      if (!plan.ok) return fail(plan.message, plan.error);
      const { ops, label, groups, pruned, summary } = plan;
      if (req.apply === false || !ops.length) return ok({ status: plannedStatus(plan), groups, pruned, summary, applied: 0, dropped: [] });
      const done = this.edit(doc.id, 'edit', ops, label);
      if (!done.ok) return done;
      const dropped = done.data.dropped.map(({ op, reason }) => ({ op, reason }));
      if (!done.data.ok) return fail(dropped[0]?.reason ?? 'The takes could not be changed.');
      return ok({ status: 'applied', groups, pruned, summary, applied: ops.length - dropped.length, dropped });
    }).catch(error => fail(toErrorMessage(error)));
  }

  private position(): number { return this.player?.position() ?? this.seconds; }
  async getPosition(): Promise<Reply<ArrangementPlayheadSample>> {
    return ok({ playing: !!this.player, positionSeconds: this.position() });
  }

  async play(fromSeconds?: number): Promise<Reply<true>> {
    const ready = this.read();
    if (!ready.ok) return ready;
    if (!ready.data.arrangement) return fail('Start an arrangement first.', 'NO_ARRANGEMENT');
    const refusal = freezePlayRefusal();
    if (refusal) return fail(refusal.message, refusal.code);
    const from = fromSeconds ?? this.position();
    if (!Number.isFinite(from) || from < 0) return fail('Invalid arrangement position.');
    this.halt(false);
    this.cutTail();
    this.engine.stop();
    const request = this.pending = new AbortController();
    try {
      // The layers are rendered from the saved song: a knob turned just before Play is still on its way there.
      // A browser starts sound only from the press itself, so that is asked for before the wait.
      void this.engine.resume().catch(() => undefined);
      await this.session.settled();
      if (request.signal.aborted) return cancelled();
      const read = this.read(ready.data.projectId);
      if (!read.ok) return read;
      const state = read.data;
      const sound = soundOf(state);
      const player = await this.make(state, from, request.signal, this.loopOf(state, state.arrangement!));
      if (request.signal.aborted || this.activeProject() !== state.projectId) {
        player.stop();
        return cancelled();
      }
      this.player = player;
      this.sound = sound;
      if (this.withoutLevels) player.sceneLevels(true);
      this.setLevels(); // a fader or an effect may have been turned while it was made
      this.engine.arrangerStarted();
      this.mode(true);
      this.emit('engine:playbackOwnerChanged', { owner: 'arrangement' });
      this.emit('engine:arrangementStateChanged', { property: 'playing', value: true });
      this.tellStart(from, player.position());
      this.updateMeters();
      return player.notice ? { ok: true, data: true, userMessage: player.notice } : ok(true);
    } catch (error) {
      return request.signal.aborted ? cancelled() : fail(toErrorMessage(error));
    } finally {
      if (this.pending === request) this.pending = undefined;
    }
  }

  /** The song was changed while it plays: the levels at once, the rest a moment later. */
  private changed(): void {
    if (!this.player && !this.pending) return;
    this.setLevels();
    this.renewTimer ??= setTimeout(() => {
      this.renewTimer = undefined;
      void this.renew();
    }, RENEW_MS);
  }

  private setLevels(): void {
    if (this.player) this.player.setLevels(loadProjectState(this.activeProject()), getBrowserPluginStateStore().listAllTracks());
  }

  /** Makes the changed song while the one before plays on, then goes on with it where that one is. */
  private async renew(tries = RENEW_TRIES): Promise<void> {
    const before = this.player;
    // Play is still being made: when that is done it is asked again.
    if (this.renewing || this.pending) return this.changed();
    if (!before) return;
    const request = this.renewing = new AbortController();
    try {
      const read = this.read();
      if (!read.ok) return;
      const state = read.data;
      const sound = soundOf(state);
      if (sound === this.sound) return;
      const loop = this.loopOf(state, state.arrangement!);
      const song = state.projectId;
      const player = await this.make(state, before.position(), request.signal, loop, before, () => this.activeProject() === song);
      if (request.signal.aborted) {
        player.stop();
        return;
      }
      this.player = player;
      this.sound = sound;
      for (const one of this.left) if (one.over()) this.left.delete(one);
      this.left.add(before);
      const [oldest] = this.left;
      if (this.left.size > MOST_LEFT) {
        oldest.stop();
        this.left.delete(oldest);
      }
      if (this.withoutLevels) player.sceneLevels(true);
      this.setLevels();
      // A row's Mute may have been pressed while it was made.
      const now = this.read();
      if (now.ok && now.data.arrangement) player.mix(new Set(lowerLiteral(now.data.arrangement, catalogOf(now.data)).silentStems));
      if (player.notice) this.warn(player.notice);
    } catch (error) {
      if (request.signal.aborted) return;
      if (error instanceof OtherTimeline) await this.play(this.position());
      else if (error instanceof RanLate && tries > 1) setTimeout(() => void this.renew(tries - 1), RENEW_MS);
      else {
        // Not again for the same song: the next change is another try.
        const read = this.read();
        if (read.ok) this.sound = soundOf(read.data);
        this.warn(toErrorMessage(error), 'The song plays on as it was before the change');
      }
    } finally {
      this.renewing = null;
    }
  }

  private warn(message: string, title = 'The song plays without a part'): void {
    window.dispatchEvent(new CustomEvent('sas:plugin-toast', { detail: { type: 'warning', title, message } }));
  }

  private async make(
    state: BrowserProjectState, from: number, signal: AbortSignal, loop: ArrangementLoop,
    before: ArrangementPlayback | null = null, wanted?: () => boolean,
  ): Promise<ArrangementPlayback> {
    const bpm = safeEngineBpm(state.bpm, this.engine.getState().bpm);
    const player: ArrangementPlayback = await playArrangement(this.engine, state, catalogOf(state), bpm, from, signal, () => {
      if (this.player !== player) return;
      this.halt(true);
      this.emit('engine:arrangementEnded', {});
    }, (message) => this.warn(message), loop.enabled ? loop : null, before, wanted);
    return player;
  }

  private halt(rewind: boolean): void {
    clearTimeout(this.startTimer);
    this.renewing?.abort();
    this.pending?.abort();
    this.pending = undefined;
    this.seconds = rewind ? 0 : this.position();
    if (!this.player) return;
    // As on Desktop, the effects ring out; no tail of one song rings into the next.
    this.cutTail();
    const song = this.activeProject();
    this.ended = this.player;
    for (const one of [...this.left, this.ended]) one.end(() => this.activeProject() === song);
    this.player = null;
    this.updateMeters();
    this.emit('engine:arrangementStateChanged', { property: 'playing', value: false });
    this.emit('engine:playbackOwnerChanged', { owner: null });
  }

  private cutTail(): void {
    for (const one of this.left) one.stop();
    this.left.clear();
    this.ended?.stop();
    this.ended = null;
  }

  /** The arrangement is what plays now. */
  plays(): boolean { return this.player !== null; }

  async stop(rewind = false): Promise<Reply<true>> {
    this.halt(rewind);
    return ok(true);
  }

  async seek(seconds: number): Promise<Reply<true>> {
    if (!Number.isFinite(seconds) || seconds < 0) return fail('Invalid arrangement position.');
    const state = this.read();
    if (!state.ok) return state;
    if (!state.data.arrangement) return fail('Start an arrangement first.', 'NO_ARRANGEMENT');
    if (this.player || this.pending) return this.play(seconds);
    this.seconds = seconds;
    return ok(true);
  }

  /** Play answers a moment before its first sound, and the first Play of a page waits for the speaker too. The line starts with the sound. */
  private tellStart(startSeconds: number, waitsAt: number): void {
    clearTimeout(this.startTimer);
    this.startTimer = setTimeout((): void => {
      if (!this.player) return;
      const positionSeconds = this.player.position();
      if (positionSeconds === waitsAt) return this.tellStart(startSeconds, waitsAt);
      this.delay = outputDelay(this.engine.contextNow());
      this.emit('arrangement:playback-event', { type: 'advancing', startSeconds, positionSeconds, latencySeconds: this.delay });
    }, 10);
  }

  /** The line stands where the song is heard. The browser knows the delay only once sound runs, and measures it on. */
  private tellDelay(): void {
    const latencySeconds = outputDelay(this.engine.contextNow());
    if (Math.abs(latencySeconds - this.delay) < 0.005) return;
    this.delay = latencySeconds;
    this.emit('arrangement:playback-event', { type: 'latency', latencySeconds });
  }

  private updateMeters(): void {
    clearInterval(this.meterTimer);
    // UI telemetry only. The audio graph runs independently of this poll.
    if (this.player && this.streaming) this.meterTimer = setInterval((): void => {
      if (!this.player) return;
      this.tellDelay();
      this.emit('engine:arrangementLevels', this.player.levels());
    }, 60);
  }

  async setLevelStreaming(enabled: boolean): Promise<Reply<true>> {
    this.streaming = enabled;
    this.updateMeters();
    return ok(true);
  }

  async clipboardGet(): Promise<Reply<ArrangementClipboard | null>> {
    return ok(this.copied?.projectId === this.activeProject() ? structuredClone(this.copied.clipboard) : null);
  }
  async clipboardSet(clipboard: ArrangementClipboard | null): Promise<Reply<true>> {
    const projectId = this.activeProject();
    this.copied = clipboard && { projectId, clipboard: structuredClone(clipboard) };
    this.emit('arrangement:clipboard-changed', { projectId, source: 'editor', clipboard });
    return ok(true);
  }

  /** The lanes' waveforms, from the saved song as Play renders it. */
  async getPeaks(req: ArrangementPeaksRequest = {}): Promise<Reply<ArrangementPeaksReply>> {
    try {
      await this.session.settled();
      const read = this.read();
      if (!read.ok) return read;
      const { projectId } = read.data;
      const bpm = safeEngineBpm(read.data.bpm, this.engine.getState().bpm);
      return ok(await this.lanes.answer(read.data, bpm, req, () => this.activeProject() === projectId));
    } catch (error) {
      return fail(toErrorMessage(error));
    }
  }

  undoRemote = unavailable('Undoing a remote edit');
  renderStale = unavailable('Preparing stems separately from playback');
  /** The page marks a section by its beats, with `setLoopRange`. */
  setLoop = unavailable('Looping a section by its name');
  acknowledgeNewLayer = unavailable('Reviewing new layers');

  /** "Match scene levels": the scenes are rendered to measure them, so nothing may play meanwhile. */
  async normalizeKickLevels(req: KickLevelsRequest = {}): Promise<Reply<KickLevelsOutcome>> {
    const stopFirst = (): Reply<never> => fail('The scenes are rendered to measure them: stop playback, then match again.', 'MEASURE_AFTER_PLAYBACK');
    const playing = (): boolean => this.player !== null || !!this.pending || this.engine.getState().playing;
    if (playing()) return stopFirst();
    try {
      await this.session.settled();
      const read = this.read();
      if (!read.ok) return read;
      const { projectId, arrangement } = read.data;
      if (!arrangement) return fail('Start an arrangement first.', 'NO_ARRANGEMENT');
      return ok(await matchScenes(read.data, catalogOf(read.data), safeEngineBpm(read.data.bpm, this.engine.getState().bpm), req, async (levels) => {
        if (this.activeProject() !== projectId) throw Error('Another project was opened while the scenes were measured. Nothing was changed.');
        const saved = await this.host.setSceneLevels(levels, 'Match scene levels');
        if (!saved.success) throw Error(saved.error ?? 'The scene levels could not be set.');
      }));
    } catch (error) {
      return fail(toErrorMessage(error), 'MEASURE_FAILED');
    }
  }

  /** The level on the scene's card. Null puts it back to 0 dB. */
  async setSceneGain(sceneId: string, gainDb: number | null): Promise<Reply<true>> {
    const read = this.read();
    if (!read.ok) return read;
    if (!read.data.scenes[sceneId]) return fail('This project has no such scene.', 'NO_SCENE');
    if (gainDb !== null && (typeof gainDb !== 'number' || !Number.isFinite(gainDb))) return fail('Invalid scene level.', 'INVALID_PARAMS');
    try {
      const saved = await this.host.setSceneLevels([{ sceneId, levelDb: gainDb ?? 0 }], 'Change scene level');
      return saved.success ? ok(true) : fail(saved.error ?? 'The scene level could not be set.');
    } catch (error) {
      return fail(toErrorMessage(error));
    }
  }

  /** "Hear without": the song plays without its scenes' levels until this is taken back or the page closes. Nothing is saved. */
  async setSceneGainsBypassed(bypassed: boolean): Promise<Reply<true>> {
    this.withoutLevels = bypassed === true;
    this.player?.sceneLevels(this.withoutLevels);
    return ok(true);
  }

  // The Mix as a file. The dialog asks how far it is through the two job tools, as on Desktop.
  readonly songExport = new BrowserSongExport(
    undefined,
    undefined,
    undefined,
    async (plan, signal, progress) => {
      const made = await this.publishing.makeSongBytes(plan, catalogOf(plan.project), progress, signal);
      return { bytes: made.bytes, scenes: made.scenes, large: made.large, frames: made.frames, transitions: made.transitions };
    },
  );

  private bounceName(): string { return `${this.host.songName() ?? 'Song'} Bounce`; }

  async exportContext(): Promise<Reply<ArrangementExportContext>> {
    const read = this.read();
    if (!read.ok) return read;
    const { arrangement } = read.data;
    if (!arrangement) return fail('Start an arrangement first.', 'NO_ARRANGEMENT');
    const catalog = catalogOf(read.data);
    const names = new Map<string, string | null | undefined>(catalog.tracks.map(track => [track.id, track.name]));
    return ok({
      defaultFolder: '', download: true, defaultName: this.bounceName(), runningJobId: this.songExport.runningId(),
      silencedRows: (lowerLiteral(arrangement, catalog).silentStems ?? []).map(id => ({ name: names.get(id) ?? 'Track' })),
    });
  }

  // Arrow functions: the dialog takes these two off their object before it calls them.
  export = async (params: Record<string, unknown> = {}): Promise<SongExportAnswer> => {
    await this.session.settled();
    const read = this.read();
    if (!read.ok) return { success: false, action: 'arrangement_export', message: read.error, error: read.error };
    const state = read.data;
    return this.songExport.begin(state, catalogOf(state), safeEngineBpm(state.bpm, this.engine.getState().bpm), { name: this.bounceName(), ...params });
  };

  exportCancel = async (jobId?: string): Promise<SongExportAnswer> => this.songExport.cancel(jobId);

  /** The song on the music site. */
  readonly publishing: BrowserSongPublish;
  /** The Transitions tab, and the agent's tools for it. */
  get transitions(): BrowserSongPublish['transitions'] { return this.publishing.transitions; }

  chooseExportFolder = unavailable('Arrangement export');
}

export function createBrowserArrangement(
  session: BrowserProjectSession, engine: BrowserAudioEngine, host: ArrangementHost,
): BrowserArrangement {
  return new BrowserArrangement(session, engine, host);
}
