/**
 * S-487 (L5 S4): a fake engine core for the write-path tests, over the S3 fixture project "Song".
 *
 * It answers the wire as the core does (`~/sas-lab/sas-engine-core` branch `s479-c8a`, control.rs / command.rs):
 *   - `intent.submit {command, params, actor, group?, baseSeq?}` → `{seq, scope, result}`; an `intent.batch` is ONE
 *     seq; an unchanged value is `{changed: false, headSeq}`; typed refusals are `{errorCode, details}`
 *     (`SEQ_CONFLICT {seq}`, `READ_ONLY {why}`, `NOT_FOUND`, `SCENE_IN_USE`, `NOTHING_TO_UNDO`, …);
 *   - `intent.undo` / `intent.redo` → `{seq, scope, undoes | redoes, steps?}` over the D26 steps (one group = one step);
 *   - `intent.log` → `{entries, firstSeq, lastSeq}`;
 *   - before each write's reply it publishes `event.intentApplied {seq, actor, command, scope}` (the S3 store
 *     re-reads the snapshot on it), exactly the core's order.
 * It applies the commands S4's core handlers send to a JSON copy of the project, so a read after a write sees it.
 * D26 steps as the core forms them (`crates/model/src/log.rs` `joins`): an entry joins the step on top when it carries
 * the same group and, for a `plan:` token, the step holds fewer than 4,096 entries; for any other (gesture) token,
 * fewer than 256 and within 1,500 ms of the step's last entry (on the fake's clock, `now`). Notes are removed by value
 * with multiplicity, as `apply.rs` does.
 * Nothing here opens a socket or touches the disk.
 */

import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import type { CoreIntentEngine } from '../../core-intents';
import { makeCoreIntentClient, _setCoreIntentClientForTests } from '../../core-intents';
import type { CoreProjectClient } from '../../core-project-client';
import { IDS, PACKAGE_PATH, PROJECT_REF_ID, snapshot, songProject } from './core-s3-transcripts';
import { setCurrentCoreProject, type CoreProjectState } from '../../core-project-state';
import { coreDocumentStoreFor, peekCoreDocumentStore, _resetCoreDocumentRuntimeForTests } from '../../core-document-runtime';

type Json = Record<string, unknown>;

export interface WireCall {
  method: string;
  params: Json;
}

interface LogEntry {
  seq: number;
  at: number;
  /** The seq of the first entry of the step this entry joined. */
  stepOf: number;
  actor: string;
  command: string;
  group: string | null;
  scope: string[];
  before: string;
  undone: boolean;
}

function fail(errorCode: string, error: string, details?: unknown): BridgeResult<unknown> {
  return { ok: false, errorCode, error, ...(details !== undefined ? { details } : {}) };
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export class FakeCore implements CoreIntentEngine {
  /** The engine's words at the bottom of the history. */
  nothingToUndo = 'Nothing to undo';
  project: Json = songProject();
  seq = 3;
  readOnly: string | null = null;
  readonly calls: WireCall[] = [];
  readonly clips = new Map<string, Array<{ start: number; dur: number; pitch: number; vel: number }>>();
  /** The next intent.submit answers this refusal instead (once). */
  failNext: { errorCode: string; error: string; details?: unknown } | null = null;
  /** The arrangement uses these scenes (`scene.remove` → SCENE_IN_USE). */
  readonly scenesInUse = new Set<string>();
  /** The open the fake's seqs belong to, as `intent.history` names it. */
  openEpoch = '00000000000000fa';
  /** When false, the fake publishes no intentApplied (the store then needs a forced re-read). */
  publishEvents = true;
  /** The fake's clock (ms) for the D26 gesture window. */
  now = 1_700_000_000_000;
  /** The next write applies, then the link "drops": answered like callMethod's maybe-applied failure (no errorCode). */
  dropAfterSend = false;
  /** Runs once at the next intent.submit, before its baseSeq check: another actor's edit landing mid-call. */
  onNextSubmit: (() => void) | null = null;
  /** When true, project.snapshot fails (the store cannot catch up). */
  snapshotFails = false;
  private log: LogEntry[] = [];
  private redo: Array<LogEntry & { steps?: number[] }> = [];
  private listener: ((name: string, params: Json) => void) | null = null;
  private minted = 0;

  constructor() {
    this.clips.set(IDS.clipBass, [
      { start: 0, dur: 48_000, pitch: 36, vel: 100 },
      { start: 96_000, dur: 48_000, pitch: 43, vel: 90 },
    ]);
  }

  /** The S3 store's client over this fake. */
  projectClient(): CoreProjectClient {
    const head = (): Json => ({
      ...snapshot({ seq: this.seq, project: clone(this.project), readOnly: this.readOnly, mode: this.readOnly ? 'readOnly' : 'readWrite' }),
      undo: { depth: this.log.filter((e) => !e.undone).length, redoDepth: this.redo.length },
    });
    return {
      stopTransport: () => Promise.resolve(),
      open: () => Promise.reject(new Error('unused')),
      create: () => Promise.reject(new Error('unused')),
      save: () => Promise.reject(new Error('unused')),
      saveAs: () => Promise.reject(new Error('unused')),
      close: () => Promise.reject(new Error('unused')),
      snapshotHead: () => Promise.reject(new Error('unused')),
      snapshot: async () => {
        if (this.snapshotFails) return { ok: false, errorCode: 'ENGINE_BUSY', error: 'busy (fake)' };
        const raw = head();
        return {
          ok: true,
          data: {
            head: {
              seq: this.seq,
              committed: { generation: 1, lastSeq: this.seq },
              mode: 'readWrite',
              readOnly: this.readOnly,
              project: { id: IDS.project, name: String(this.project.name), tempo: Number(this.project.tempo) },
            },
            raw,
          },
        };
      },
      clips: async (ids?: string[]) => ({
        ok: true,
        data: { clips: (ids ?? [...this.clips.keys()]).map((id) => ({ id, notes: clone(this.clips.get(id) ?? []) })) },
      }),
      onEvent: () => () => undefined,
    };
  }

  /** Where the fake publishes its events (the store's handleEvent, names without `event.`). */
  onEvent(listener: (name: string, params: Json) => void): void {
    this.listener = listener;
  }

  initialSnapshot(): Json {
    return snapshot({ seq: this.seq, project: clone(this.project) });
  }

  // -------------------------------------------------------------------------------------------------------------
  // The model walks
  // -------------------------------------------------------------------------------------------------------------

  private decks(): Array<{ id: string; scenes: Json[] }> {
    return this.project.decks as Array<{ id: string; scenes: Json[] }>;
  }

  protected scene(id: string): Json | null {
    for (const d of this.decks()) for (const s of d.scenes) if (s.id === id) return s;
    return null;
  }

  protected track(id: string): { track: Json; scene: Json } | null {
    for (const d of this.decks()) for (const s of d.scenes) for (const t of s.tracks as Json[]) if (t.id === id) return { track: t, scene: s };
    return null;
  }

  private strip(id: string): Json | null {
    return this.track(id)?.track ?? this.scene(id);
  }

  private mint(): string {
    this.minted++;
    return `eeeeeeee-eeee-4eee-8eee-${String(this.minted).padStart(12, '0')}`;
  }

  /** Apply one command; returns `{scope, result}` or a refusal. */
  /** S-496: protected so the S6 fake (core-s6-fake-core.ts) adds the C-8 commands. */
  protected apply(command: string, p: Json): { scope: string[]; result: Json } | BridgeResult<unknown> {
    switch (command) {
      case 'mix.setLevel':
      case 'mix.setPan':
      case 'mix.setMute':
      case 'mix.setSolo': {
        const s = this.strip(String(p.strip));
        if (!s) return fail('NOT_FOUND', `no strip ${String(p.strip)}`, { kind: 'strip', value: p.strip });
        const field = { 'mix.setLevel': 'levelDb', 'mix.setPan': 'pan', 'mix.setMute': 'muted', 'mix.setSolo': 'soloed' }[command] as string;
        const value = p[field === 'levelDb' ? 'levelDb' : field === 'pan' ? 'pan' : field === 'muted' ? 'muted' : 'soloed'];
        if (s[field] === value) return fail('UNCHANGED', 'unchanged');
        s[field] = value;
        return { scope: [`track:${String(p.strip)}:${field}`], result: {} };
      }
      case 'track.rename': {
        const t = this.track(String(p.trackId));
        if (!t) return fail('NOT_FOUND', 'no track', { kind: 'track', value: p.trackId });
        t.track.name = p.name;
        return { scope: [`track:${String(p.trackId)}:name`], result: {} };
      }
      case 'track.remove': {
        const t = this.track(String(p.trackId));
        if (!t) return fail('NOT_FOUND', 'no track', { kind: 'track', value: p.trackId });
        t.scene.tracks = (t.scene.tracks as Json[]).filter((x) => x.id !== p.trackId);
        return { scope: [`track:${String(p.trackId)}`], result: {} };
      }
      case 'track.move': {
        // S-509 F1: as the core (command.rs `o.opt_uuid("busId")`): the key is required, a uuid or null.
        if (!Object.prototype.hasOwnProperty.call(p, 'busId')) return fail('INVALID_PARAMS', 'Invalid params: /busId: missing field', { pointer: '/busId', why: 'missing field' });
        if (p.busId !== null && typeof p.busId !== 'string') return fail('INVALID_PARAMS', 'Invalid params: /busId: expected a string or null', { pointer: '/busId' });
        const t = this.track(String(p.trackId));
        if (!t) return fail('NOT_FOUND', 'no track', { kind: 'track', value: p.trackId });
        const list = (t.scene.tracks as Json[]).filter((x) => x.id !== p.trackId);
        list.splice(Number(p.index), 0, t.track);
        t.scene.tracks = list;
        return { scope: [`scene:${String(t.scene.id)}:tracks`], result: {} };
      }
      case 'scene.insert': {
        const deck = this.decks().find((d) => d.id === p.deckId);
        if (!deck) return fail('INVALID_PARAMS', 'deckId');
        const asked = (p.scene as Json).id;
        if (typeof asked === 'string' && this.scene(asked)) return fail('ID_IN_USE', `scene ${asked} is in the document`, { id: asked });
        const id = typeof asked === 'string' ? asked : this.mint();
        const sc = { ...(p.scene as Json), id, meta: { ...(((p.scene as Json).meta as Json | undefined) ?? {}) }, chords: { locked: false, seed: null, segments: [] }, key: null, kind: { type: 'scene' }, data: {} };
        deck.scenes.splice(Number(p.index), 0, sc);
        return { scope: [`scene:${id}`], result: { sceneId: id } };
      }
      case 'scene.remove': {
        if (this.scenesInUse.has(String(p.sceneId))) return fail('SCENE_IN_USE', 'the arrangement uses this scene', { sceneId: p.sceneId });
        for (const d of this.decks()) d.scenes = d.scenes.filter((s) => s.id !== p.sceneId);
        return { scope: [`scene:${String(p.sceneId)}`], result: {} };
      }
      case 'scene.rename':
      case 'scene.setLength':
      case 'scene.setMeter': {
        const s = this.scene(String(p.sceneId));
        if (!s) return fail('NOT_FOUND', 'no scene', { kind: 'scene', value: p.sceneId });
        if (command === 'scene.rename') s.name = p.name;
        // As the engine: another length clears the scene's chords in the same step; the same length keeps them.
        if (command === 'scene.setLength' && s.lengthBars !== p.bars) {
          s.lengthBars = p.bars;
          s.chords = { ...(s.chords as Record<string, unknown>), segments: [] };
        }
        if (command === 'scene.setMeter') s.meter = { num: p.num, den: p.den };
        return { scope: [`scene:${String(p.sceneId)}`], result: {} };
      }
      case 'project.setTempo':
        this.project.tempo = p.bpm;
        return { scope: ['project:tempo'], result: {} };
      case 'clip.editNotes': {
        const id = String(p.clipId);
        const have = this.clips.get(id) ?? [];
        const remove = p.remove as Array<{ start: number; dur: number; pitch: number; vel: number }>;
        const key = (n: { start: number; dur: number; pitch: number; vel: number }): string => `${n.start}/${n.dur}/${n.pitch}/${n.vel}`;
        const left = [...have];
        for (const n of remove) {
          const at = left.findIndex((x) => key(x) === key(n));
          if (at < 0) return fail('NOT_FOUND', `note ${key(n)} is not in clip ${id}`, { kind: 'note', value: key(n) });
          left.splice(at, 1);
        }
        this.clips.set(id, [...left, ...(p.add as Array<{ start: number; dur: number; pitch: number; vel: number }>)]);
        return { scope: [`clip:${id}`], result: {} };
      }
      default:
        return fail('INVALID_PARAMS', `the fake does not serve ${command}`);
    }
  }

  protected publish(name: string, params: Json): void {
    if (this.publishEvents) this.listener?.(name, params);
  }

  // -------------------------------------------------------------------------------------------------------------
  // The wire
  // -------------------------------------------------------------------------------------------------------------

  async coreIntentSubmit(params: Json): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'intent.submit', params: clone(params) });
    if (this.onNextSubmit) {
      const run = this.onNextSubmit;
      this.onNextSubmit = null;
      run();
    }
    if (this.failNext) {
      const f = this.failNext;
      this.failNext = null;
      return fail(f.errorCode, f.error, f.details);
    }
    if (this.readOnly) return fail('READ_ONLY', `The project is read-only: ${this.readOnly}`, { why: this.readOnly });
    if (typeof params.baseSeq === 'number' && params.baseSeq !== this.seq) {
      return fail('SEQ_CONFLICT', `baseSeq ${params.baseSeq} is not the document's seq ${this.seq}`, { seq: this.seq });
    }
    const command = String(params.command);
    const before = JSON.stringify({ project: this.project, clips: [...this.clips.entries()] });
    const members: Array<{ command: string; params: Json }> =
      command === 'intent.batch' ? ((params.params as Json).intents as Array<{ command: string; params: Json }>) : [{ command, params: params.params as Json }];
    const scope: string[] = [];
    let result: Json = {};
    for (const m of members) {
      const r = this.apply(m.command, m.params);
      if ('ok' in r) {
        // all or nothing
        const restored = JSON.parse(before) as { project: Json; clips: Array<[string, Array<{ start: number; dur: number; pitch: number; vel: number }>]> };
        this.project = restored.project;
        this.clips.clear();
        for (const [k, v] of restored.clips) this.clips.set(k, v);
        if (r.errorCode === 'UNCHANGED') return { ok: true, data: { changed: false, headSeq: this.seq } };
        return r;
      }
      scope.push(...r.scope);
      result = { ...result, ...r.result };
    }
    this.seq++;
    const actor = typeof params.actor === 'string' ? params.actor : 'app';
    const group = typeof params.group === 'string' ? params.group : null;
    this.log.push({ seq: this.seq, at: this.now, stepOf: this.joinStep(group), actor, command, group, scope, before, undone: false });
    this.redo = [];
    this.publish('intentApplied', { seq: this.seq, actor, command, scope });
    if (this.dropAfterSend) {
      this.dropAfterSend = false;
      return { ok: false, error: "socket hang up ('intent.submit' was not retried: it may already have been applied — verify state and re-issue if needed)" };
    }
    return { ok: true, data: { seq: this.seq, scope, result } };
  }

  /** D26 (log.rs `joins`): the step the next entry with `group` joins (its first seq), or a new one (the next seq). */
  private joinStep(group: string | null): number {
    const live = this.log.filter((e) => !e.undone);
    const top = live[live.length - 1];
    const next = this.seq;
    if (!top || group === null || top.group !== group) return next;
    const step = live.filter((e) => e.stepOf === top.stepOf);
    if (group.startsWith('plan:')) return step.length < 4096 ? top.stepOf : next;
    return step.length < 256 && this.now - top.at <= 1500 ? top.stepOf : next;
  }

  /** D26: the newest step: the trailing live entries that joined the same step. */
  private lastStep(): LogEntry[] {
    const live = this.log.filter((e) => !e.undone);
    const last = live[live.length - 1];
    if (!last) return [];
    return live.filter((e) => e.stepOf === last.stepOf);
  }

  /** false: an engine that does not know `intent.undo {redo: false}`, and ignores it. */
  undoTakesRedo = true;

  async coreIntentStep(undo: boolean, params: Json): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: undo ? 'intent.undo' : 'intent.redo', params: clone(params) });
    if (this.readOnly) return fail('READ_ONLY', 'read-only', { why: this.readOnly });
    if (params.baseEpoch !== undefined && params.baseEpoch !== this.openEpoch) return fail('SEQ_CONFLICT', 'the base was read in another open', { seq: this.seq, openEpoch: this.openEpoch, reason: 'reopened' });
    if (typeof params.baseSeq === 'number' && params.baseSeq !== this.seq) return fail('SEQ_CONFLICT', `baseSeq ${params.baseSeq} is not the document's seq ${this.seq}`, { seq: this.seq });
    const actor = typeof params.actor === 'string' ? params.actor : 'app';
    if (undo) {
      const step = this.lastStep();
      const first = step[0];
      if (!first) return fail('NOTHING_TO_UNDO', this.nothingToUndo);
      const restored = JSON.parse(first.before) as { project: Json; clips: Array<[string, Array<{ start: number; dur: number; pitch: number; vel: number }>]> };
      const after = JSON.stringify({ project: this.project, clips: [...this.clips.entries()] });
      this.project = restored.project;
      this.clips.clear();
      for (const [k, v] of restored.clips) this.clips.set(k, v);
      for (const e of step) e.undone = true;
      const seqs = step.map((e) => e.seq);
      this.redo.push({ ...first, before: after, steps: seqs });
      if (params.redo === false && this.undoTakesRedo) this.redo.length = 0;
      this.seq++;
      const scope = step.flatMap((e) => e.scope);
      this.publish('intentApplied', { seq: this.seq, actor, command: 'intent.undo', scope });
      return { ok: true, data: { seq: this.seq, scope, undoes: Math.max(...seqs), ...(seqs.length > 1 ? { steps: seqs } : {}) } };
    }
    const r = this.redo.pop();
    if (!r) return fail('NOTHING_TO_REDO', 'Nothing to redo');
    for (const e of this.log) if ((r.steps ?? [r.seq]).includes(e.seq)) e.undone = false;
    const restored = JSON.parse(r.before) as { project: Json; clips: Array<[string, Array<{ start: number; dur: number; pitch: number; vel: number }>]> };
    this.project = restored.project;
    this.clips.clear();
    for (const [k, v] of restored.clips) this.clips.set(k, v);
    this.seq++;
    this.publish('intentApplied', { seq: this.seq, actor, command: 'intent.redo', scope: r.scope });
    // As the core answers: a step of several entries names every seq it redid.
    return { ok: true, data: { seq: this.seq, scope: r.scope, redoes: r.seq, ...(r.steps && r.steps.length > 1 ? { steps: r.steps } : {}) } };
  }

  async coreIntentLog(params: Json): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'intent.log', params: clone(params) });
    const from = Number(params.fromSeq ?? 1);
    const entries = this.log.filter((e) => e.seq >= from).slice(0, Number(params.limit ?? 1000));
    return {
      ok: true,
      data: {
        entries: entries.map((e) => ({ seq: e.seq, actor: e.actor, at: 1_700_000_000_000, command: e.command, params: {}, scope: e.scope, ...(e.group ? { group: e.group } : {}) })),
        firstSeq: 1,
        lastSeq: this.seq,
      },
    };
  }

  /** P4a: `intent.history {limit}` as intent_history.rs answers it: the D26 steps, each side top first. */
  async coreIntentHistory(params: Json): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'intent.history', params: clone(params) });
    const limit = Number(params.limit ?? 8);
    if (!Number.isInteger(limit) || limit < 1 || limit > 16) return fail('INVALID_PARAMS', 'Invalid params: /limit: 1-16', { pointer: '/limit' });
    const live = this.log.filter((e) => !e.undone);
    const steps = new Map<number, LogEntry[]>();
    for (const e of live) steps.set(e.stepOf, [...(steps.get(e.stepOf) ?? []), e]);
    const view = (entries: LogEntry[], undo: boolean): Json => {
      const newest = [...entries].reverse();
      return {
        id: entries[0]?.stepOf ?? 0,
        size: entries.length,
        [undo ? 'undoCommand' : 'redoCommand']: entries.length === 1 ? (undo ? 'intent.undo' : 'intent.redo') : undo ? 'intent.undoStep' : 'intent.redoStep',
        seqs: newest.map((e) => e.seq),
        seqsComplete: true,
        folds: 0,
        entries: newest.slice(0, 8).map((e) => ({ seq: e.seq, actor: e.actor, at: e.at, command: e.command, ...(e.group ? { group: e.group } : {}), folds: 0 })),
        entriesComplete: entries.length <= 8,
        membersComplete: true,
      };
    };
    const done = [...steps.values()].reverse();
    const redo = [...this.redo].reverse();
    return {
      ok: true,
      data: {
        seq: this.seq,
        stackSeq: this.seq,
        firstSeq: 1,
        openEpoch: this.openEpoch,
        readOnly: this.readOnly !== null,
        held: false,
        undoDepth: done.length,
        redoDepth: redo.length,
        undo: done.slice(0, limit).map((s) => view(s, true)),
        undoMore: done.length > limit,
        redo: redo.slice(0, limit).map((e) => view([e], false)),
        redoMore: redo.length > limit,
      },
    };
  }

  async coreEntityPutData(params: Json): Promise<BridgeResult<unknown>> {
    this.calls.push({ method: 'entity.putData', params: clone(params) });
    if (this.readOnly) return fail('READ_ONLY', 'read-only', { why: this.readOnly });
    this.seq++;
    return { ok: true, data: { ref: 'data/0000000000000000000000000000000000000000000000000000000000000000.json', seq: this.seq } };
  }

  /** The intent.submit calls, in order. */
  submits(): Json[] {
    return this.calls.filter((c) => c.method === 'intent.submit').map((c) => c.params);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The harness: the fake core as the app's open core project
// ---------------------------------------------------------------------------------------------------------------


export function coreState(patch: Partial<CoreProjectState> = {}): CoreProjectState {
  return {
    id: PROJECT_REF_ID,
    path: PACKAGE_PATH,
    uuid: IDS.project,
    name: 'Song',
    tempo: 120,
    mode: 'readWrite',
    readOnly: false,
    readOnlyWhy: null,
    seq: 3,
    committed: { generation: 1, lastSeq: 3 },
    notices: [],
    openedAt: 0,
    ...patch,
  };
}

/** Open the fake core as the current core project: the S3 store holds its snapshot and sees its events. */
export function installFakeCore(fake: FakeCore = new FakeCore(), state: Partial<CoreProjectState> = {}): FakeCore {
  _resetCoreDocumentRuntimeForTests(() => undefined);
  const store = coreDocumentStoreFor(fake.projectClient());
  const r = store.reset(fake.initialSnapshot(), PROJECT_REF_ID);
  if (!r.ok) throw new Error(r.error);
  fake.onEvent((name, params) => peekCoreDocumentStore()?.handleEvent(name, params));
  setCurrentCoreProject(coreState(state));
  _setCoreIntentClientForTests(makeCoreIntentClient(async () => fake));
  return fake;
}

export function uninstallFakeCore(): void {
  setCurrentCoreProject(null);
  _setCoreIntentClientForTests(null);
  _resetCoreDocumentRuntimeForTests(null);
}
