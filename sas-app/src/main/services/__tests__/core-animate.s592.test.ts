/**
 * @jest-environment node
 *
 * S-592: the Animate panel on projects of the engine core (core-animate.ts), through the S5 dispatch
 * (`dispatchCoreHostMethod`) over the fake core's Motion / Ducker / volume-lane wire (fixtures/core-animate-fake.ts):
 *   - the four host methods (and the target picker's listSceneTracks) are routed, not refused for "parameter
 *     automation" (Animate never sends plugin.setParameterAutomation);
 *   - setAnimation pushes plugin.setMotion / plugin.setSidechain / track.setVolumeAutomation on the target tracks and
 *     keeps the specs + push record as the panel's scene data in the document (the S6 port), all in ONE D26 group;
 *   - a duck's onsets come from the document's clips of its source tracks; the scene shape and tempo from the
 *     document;
 *   - removeAnimation clears only what the track holds; a refresh that moves nothing sends nothing;
 *   - the refresh service follows document changes on core projects, listing scenes from the document;
 *   - D-452: the music DB and the legacy engine are never touched.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const mockGetDatabase = jest.fn((): never => {
  throw new Error('the music DB was read');
});
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentByPluginId: jest.fn(async () => undefined),
    getInstrumentByName: jest.fn(async () => undefined),
    getByClassId: jest.fn(async () => undefined),
    getInstrumentPluginIdSet: jest.fn(async () => new Set()),
    getFxPluginIdSet: jest.fn(async () => new Set()),
    getFxByPluginId: jest.fn(async () => undefined),
  },
}));
jest.mock('../core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));

import { CORE_HOST_HANDLERS, dispatchCoreHostMethod, type CoreHostCall } from '../core-host-methods';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../core-plugin-hosting';
import { CORE_ANIMATE_HANDLERS, coreAnimateRefreshRows, isAnimateInputChange, sameVolumeLane } from '../core-animate';
import { classifyHostMethodForCore, coreHostUnavailableReason } from '../plugin-host-core-classification';
import { registerCorePanelDataPort, type CorePanelDataCaller, type CorePanelDataPort, type CorePanelDataScope } from '../core-panel-data-port';
import { CORE_HOSTING_WIRE_METHODS } from '../../../audio-engine/engine-mixins/plugin';
import { undoClassForPanelKey } from '../core-data-undo-ledger';
import { FakeAnimateCore } from './fixtures/core-animate-fake';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';
import { activeCoreDocument, peekCoreDocumentStore } from '../core-document-runtime';
import { findCoreScene, findCoreTrack, type CoreTrack } from '../core-document';
import { IntentLog } from '../intent-log';
import { initSidechainRefresh } from '../sidechain-refresh-service';
import { DomainEventBus } from '../domain-event-bus';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tools/tool-core-classification';
import { PluginError, type AnimateState, type AnimationSpec, type SceneTrackSummary } from '../../../shared/types/plugin-sdk.types';

const ANIMATE = '@signalsandsorcery/animate';

let fake: FakeAnimateCore;
const data = new Map<string, unknown>();
const dataWrites: Array<{ caller: CorePanelDataCaller; key: string; value: unknown }> = [];

function dataKey(c: CorePanelDataCaller, s: CorePanelDataScope, k: string): string {
  return `${c.pluginId}|${s.kind === 'scene' ? s.sceneId : 'project'}|${k}`;
}

const memoryPort: CorePanelDataPort = {
  get: async (c, s, k) => data.get(dataKey(c, s, k)) ?? null,
  getAll: async () => ({}),
  set: async (c, s, k, v) => {
    dataWrites.push({ caller: c, key: k, value: v });
    data.set(dataKey(c, s, k), v);
  },
  delete: async (c, s, k) => {
    data.delete(dataKey(c, s, k));
  },
};

function call(patch: Partial<CoreHostCall> = {}): CoreHostCall {
  return { pluginId: ANIMATE, activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID, assertCapability: () => undefined, ...patch };
}

async function run(method: string, args: unknown[], patch: Partial<CoreHostCall> = {}): Promise<unknown> {
  const p = dispatchCoreHostMethod(call(patch), method, args);
  if (p === null) throw new Error(`${method} is not routed`);
  return p;
}

async function refusal(method: string, args: unknown[], patch: Partial<CoreHostCall> = {}): Promise<PluginError> {
  try {
    await run(method, args, patch);
  } catch (e: unknown) {
    if (e instanceof PluginError) return e;
    throw e;
  }
  throw new Error(`${method} did not refuse`);
}

function trackOf(id: string): CoreTrack {
  const doc = activeCoreDocument()?.doc;
  const t = doc ? findCoreTrack(doc.project, id) : null;
  if (!t) throw new Error(`no track ${id}`);
  return t.track;
}

/** Let the store re-read the snapshot after the fake's intentApplied events. */
async function settle(): Promise<void> {
  await peekCoreDocumentStore()?.resync();
}

function spec(id: string, patch: Partial<AnimationSpec>): AnimationSpec {
  return { id, type: 'autopan', enabled: true, targets: [IDS.lead], params: { amount: 0.7 }, ...patch } as AnimationSpec;
}

const MOTION = spec('anim-motion', { type: 'autopan', targets: [IDS.lead], params: { amount: 0.7, rateQn: 4 } });
const DUCK = spec('anim-duck', { type: 'duck', targets: [IDS.bass], params: { amount: 0.6 }, listen: { sources: [IDS.drums], derive: 'midi-onsets' } });
const FADE = spec('anim-fade', { type: 'fade-out', targets: [IDS.lead2], params: { amount: 1, lengthBars: 2 } });

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockGetDatabase.mockClear();
  IntentLog.resetForTests();
  data.clear();
  dataWrites.length = 0;
  fake = new FakeAnimateCore();
  // the drums play on beats 1 and 3 of each bar of the 4-bar verse (and a doubled hit at 0 that merges)
  fake.clips.set(IDS.clipDrums, [0, 0, 2, 4, 6, 8, 10, 12, 14].map((qn) => ({ start: qn * 48_000, dur: 12_000, pitch: 36, vel: 110 })));
  installFakeCore(fake);
  _setCoreHostingEngineForTests(async () => fake);
  registerCorePanelDataPort(memoryPort);
  _resetCoreHostingForTests();
});

afterEach(() => {
  uninstallFakeCore();
  _setCoreHostingEngineForTests(null);
  registerCorePanelDataPort(null);
  jest.restoreAllMocks();
});

describe('the ledger', () => {
  it('routes the four Animate methods and the target picker; the wrong "parameter automation" reason is gone', () => {
    for (const m of ['getAnimateState', 'setAnimation', 'removeAnimation', 'refreshAnimations', 'listSceneTracks']) {
      expect([m, classifyHostMethodForCore(m)]).toEqual([m, { core: 'route' }]);
      expect(CORE_HOST_HANDLERS[m]).toBe(CORE_ANIMATE_HANDLERS[m]);
      expect(coreHostUnavailableReason(m)).toBeNull();
    }
  });

  it('sends exactly the three core methods Animate drives, and never plugin.setParameterAutomation', () => {
    for (const m of ['plugin.setMotion', 'plugin.setSidechain', 'track.setVolumeAutomation']) expect(CORE_HOSTING_WIRE_METHODS.has(m)).toBe(true);
    expect(CORE_HOSTING_WIRE_METHODS.has('plugin.setParameterAutomation')).toBe(false);
  });

  it('routes the dsl_animate_* tools; dsl_sweep (plugin-parameter automation, D-436) stays refused', () => {
    for (const t of ['dsl_animate_list', 'dsl_animate_add', 'dsl_animate_update', 'dsl_animate_remove']) {
      expect(CORE_ROUTED_TOOLS).toContain(t);
      expect(classifyToolForCore(t)).toEqual({ core: 'native', route: 'core' });
    }
    expect(classifyToolForCore('dsl_sweep')).toEqual({ core: 'unsupported', family: 'plugin-hosting' });
  });

  it('keeps the specs undoable (the music) and the push record out of undo (bookkeeping)', () => {
    expect(undoClassForPanelKey(ANIMATE, 'animate')).toBe(true);
    expect(undoClassForPanelKey(ANIMATE, 'animatePushState')).toBe(false);
  });
});

describe('setAnimation', () => {
  it('a motion on a synth track: ONE plugin.setMotion on that track, the specs in the document, one D26 group', async () => {
    const n = fake.allGroups().length;
    const state = (await run('setAnimation', [IDS.verse, MOTION])) as AnimateState;
    expect(fake.animateOf('plugin.setMotion')).toEqual([
      expect.objectContaining({ trackId: IDS.lead, target: 'pan', amount: 0.7, rateQn: 4, barQn: 4, loopLengthQn: 16, actor: `plugin:${ANIMATE}` }),
    ]);
    expect(fake.animateOf('plugin.setSidechain')).toEqual([]);
    expect(fake.animateOf('track.setVolumeAutomation')).toEqual([]);
    await settle();
    expect(trackOf(IDS.lead).chain.filter((s) => s.type === 'motion')).toHaveLength(1);
    // the specs and the push record are the panel's scene data (the S6 port), never plugin_data
    expect(data.get(`${ANIMATE}|${IDS.verse}|animate`)).toEqual({ version: 1, animations: [MOTION] });
    expect(data.get(`${ANIMATE}|${IDS.verse}|animatePushState`)).toEqual({ version: 1, pushed: { 'anim-motion': { slots: [{ trackDbId: IDS.lead, slot: 'motion' }] } } });
    // one undo step: the core's intents and the data writes carry the same group
    const groups = fake.allGroups().slice(n);
    expect(groups.length).toBe(1);
    expect(groups[0]).toBeDefined();
    expect(new Set(dataWrites.map((w) => w.caller.group))).toEqual(new Set([groups[0]]));
    expect(state.animations).toEqual([{ spec: MOTION, targets: [{ dbId: IDS.lead, name: 'Synth Lead', missing: false }], sources: [] }]);
    expect(mockGetDatabase).not.toHaveBeenCalled();
  });

  it('a duck on the bass: plugin.setSidechain with the onsets of the drums clip, from the document', async () => {
    const state = (await run('setAnimation', [IDS.verse, DUCK])) as AnimateState;
    const sent = fake.animateOf('plugin.setSidechain');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual(expect.objectContaining({ trackId: IDS.bass, amount: 0.6, presetId: 'classic', onsetsQn: [0, 2, 4, 6, 8, 10, 12, 14], loopLengthQn: 16 }));
    expect(state.animations[0]?.onsetCount).toBe(8);
    expect(state.animations[0]?.sources).toEqual([{ dbId: IDS.drums, name: 'Drums', missing: false }]);
    expect(mockGetDatabase).not.toHaveBeenCalled();
  });

  it('a fade: ONE track.setVolumeAutomation with seconds at the document tempo; the lane reads back from the snapshot', async () => {
    await run('setAnimation', [IDS.verse, FADE]);
    const sent = fake.animateOf('track.setVolumeAutomation');
    expect(sent).toHaveLength(1);
    const points = sent[0]?.points as Array<{ time: number; db: number }>;
    expect(points.length).toBeGreaterThan(1);
    // 4 bars of 4/4 at 120 bpm = 8 s; a 2-bar fade-out ends at the loop's end
    expect(points[points.length - 1]?.time).toBeCloseTo(8, 6);
    await settle();
    expect(trackOf(IDS.lead2).volumeAutomation?.length).toBe(points.length);
  });

  it('refuses a target that is not in the scene, and a slot conflict, before anything is sent', async () => {
    const e1 = await refusal('setAnimation', [IDS.verse, spec('x', { targets: [IDS.chorusPad] })]);
    expect(e1.message).toMatch(/targets not found in this scene/);
    await run('setAnimation', [IDS.verse, MOTION]);
    const before = fake.animateCalls.length;
    const e2 = await refusal('setAnimation', [IDS.verse, spec('y', { type: 'tremolo', targets: [IDS.lead] })]);
    expect(e2.message).toMatch(/conflicts with the enabled 'autopan'/);
    expect(fake.animateCalls.length).toBe(before);
  });

  it('refuses without the crossTrackAutomation capability (fail-closed when the host gives no check)', async () => {
    const e = await refusal('setAnimation', [IDS.verse, MOTION], { assertCapability: undefined });
    expect(e.code).toBe('CAPABILITY_DENIED');
    expect(fake.animateCalls).toEqual([]);
  });

  it('refuses an edit of a scene that is not the active one', async () => {
    const e = await refusal('setAnimation', [IDS.chorus, spec('c', { targets: [IDS.chorusPad] })]);
    expect(e.message).toMatch(/Animate edits target the active scene/);
  });
});

describe('removeAnimation and refreshAnimations', () => {
  it('remove clears exactly what the track holds (motion idled at 0, the lane emptied), one group', async () => {
    await run('setAnimation', [IDS.verse, MOTION]);
    await run('setAnimation', [IDS.verse, FADE]);
    await settle();
    fake.animateCalls.length = 0;
    await run('removeAnimation', [IDS.verse, 'anim-fade']);
    expect(fake.animateOf('track.setVolumeAutomation')).toEqual([expect.objectContaining({ trackId: IDS.lead2, points: [] })]);
    expect(fake.animateOf('plugin.setMotion')).toHaveLength(1); // the motion still wanted: re-sent, the core no-ops it
    await settle();
    expect(trackOf(IDS.lead2).volumeAutomation).toBeUndefined();
    fake.animateCalls.length = 0;
    const state = (await run('removeAnimation', [IDS.verse, 'anim-motion'])) as AnimateState;
    expect(fake.animateOf('plugin.setMotion')).toEqual([expect.objectContaining({ trackId: IDS.lead, amount: 0 })]);
    expect(state.animations).toEqual([]);
    expect(data.get(`${ANIMATE}|${IDS.verse}|animatePushState`)).toEqual({ version: 1, pushed: {} });
  });

  it('never clears a mechanism the track does not hold (an undo took it out): no idle slot is created', async () => {
    await run('setAnimation', [IDS.verse, MOTION]);
    await settle();
    // the motion slot leaves (as an undo of its insert would), the push record stays
    const t = (fake.project.decks as Array<{ scenes: Array<{ tracks: Array<Record<string, unknown>> }> }>)[0]?.scenes[0]?.tracks.find((x) => x.id === IDS.lead);
    if (t) t.chain = (t.chain as Array<{ type: string }>).filter((s) => s.type !== 'motion');
    await settle();
    fake.animateCalls.length = 0;
    await run('removeAnimation', [IDS.verse, 'anim-motion']);
    expect(fake.animateCalls).toEqual([]);
  });

  it('a refresh that moves nothing sends no lane and writes no record', async () => {
    await run('setAnimation', [IDS.verse, FADE]);
    await settle();
    fake.animateCalls.length = 0;
    dataWrites.length = 0;
    await run('refreshAnimations', [IDS.verse], { activeSceneId: null });
    expect(fake.animateOf('track.setVolumeAutomation')).toEqual([]);
    expect(dataWrites).toEqual([]);
  });

  it('a refresh after the source notes changed re-sends the duck with the new onsets', async () => {
    await run('setAnimation', [IDS.verse, DUCK]);
    fake.clips.set(IDS.clipDrums, [0, 4, 8, 12].map((qn) => ({ start: qn * 48_000, dur: 12_000, pitch: 36, vel: 110 })));
    peekCoreDocumentStore()?.handleEvent('intentApplied', { seq: fake.seq + 1, actor: 'user', command: 'clip.editNotes', scope: [`clip:${IDS.clipDrums}:notes`] });
    fake.seq++;
    fake.animateCalls.length = 0;
    await run('refreshAnimations', [IDS.verse], { activeSceneId: null });
    expect(fake.animateOf('plugin.setSidechain')).toEqual([expect.objectContaining({ trackId: IDS.bass, onsetsQn: [0, 4, 8, 12] })]);
  });

  it('a refresh of a scene with nothing configured, or not in the document, does nothing', async () => {
    await run('refreshAnimations', [IDS.verse], { activeSceneId: null });
    await run('refreshAnimations', ['99999999-9999-4999-8999-999999999999'], { activeSceneId: null });
    expect(fake.animateCalls).toEqual([]);
    expect(fake.allGroups()).toEqual([]);
  });
});

describe('reads', () => {
  it('getAnimateState of a scene the document does not hold answers no animations (a read never refuses)', async () => {
    expect(await run('getAnimateState', ['99999999-9999-4999-8999-999999999999'])).toEqual({ animations: [] });
  });

  it('listSceneTracks lists the active scene\'s MIDI tracks from the document, any panel\'s', async () => {
    const rows = (await run('listSceneTracks', [])) as SceneTrackSummary[];
    expect(rows.map((r) => r.dbId)).toEqual([IDS.bass, IDS.drums, IDS.lead, IDS.lead2]);
    expect(rows.find((r) => r.dbId === IDS.bass)).toEqual({ dbId: IDS.bass, name: 'Bass', role: 'bass', hasMidi: true });
    expect(rows.find((r) => r.dbId === IDS.lead)?.hasMidi).toBe(false);
    expect(mockGetDatabase).not.toHaveBeenCalled();
  });

  it('listSceneTracks lists a scene that is not open by its id, and nothing for one that is not there', async () => {
    const active = await run('listSceneTracks', []);
    const other = (await run('listSceneTracks', [IDS.chorus])) as SceneTrackSummary[];
    const inIt = findCoreScene(activeCoreDocument()!.doc.project, IDS.chorus)!.scene.tracks.map((t) => t.id);
    expect(inIt.length).toBeGreaterThan(0);
    expect(other.map((r) => r.dbId)).toEqual(inIt);
    expect(await run('listSceneTracks', ['99999999-9999-4999-8999-999999999999'])).toEqual([]);
    expect(await run('listSceneTracks', [IDS.verse])).toEqual(active);
  });

  it('sameVolumeLane compares as the core stores (clamped f32 dB, stable time order)', () => {
    expect(sameVolumeLane([{ time: 0, db: Math.fround(-80) }, { time: 1, db: 0 }], [{ time: 0, db: -120 }, { time: 1, db: 0 }])).toBe(true);
    expect(sameVolumeLane([{ time: 0, db: 0 }], [{ time: 0, db: -1 }])).toBe(false);
    expect(sameVolumeLane([], [])).toBe(true);
  });
});

describe('the refresh on core projects follows the document (sidechain-refresh-service.ts)', () => {
  it('names the document scopes that move an animation input, and none of Animate\'s own writes', () => {
    for (const k of [`clip:${IDS.clipDrums}:notes`, `track:${IDS.lead}`, `track:${IDS.lead}:meta`, `scene:${IDS.verse}:meter`, `scene:${IDS.verse}:lengthBars`, `project:${IDS.project}:tempo`, '*']) {
      expect([k, isAnimateInputChange([k])]).toEqual([k, true]);
    }
    for (const k of [`slot:${IDS.slotReverb}`, `track:${IDS.lead}:chain`, `track:${IDS.lead}:volumeAutomation`, `scene:${IDS.verse}:data`, `track:${IDS.lead}:levelDb`]) {
      expect([k, isAnimateInputChange([k])]).toEqual([k, false]);
    }
  });

  it('lists the configured scenes from the document data and refreshes them on a notes change only', async () => {
    jest.useFakeTimers();
    try {
      const scene = (fake.project.decks as Array<{ scenes: Array<Record<string, unknown>> }>)[0]?.scenes[0] as Record<string, unknown>;
      scene.data = { [`${ANIMATE}/animate`]: { ref: 'data/0000000000000000000000000000000000000000000000000000000000000001.json', blobs: [], ids: [], undo: true } };
      await settle();
      expect(coreAnimateRefreshRows()).toEqual([{ pluginId: ANIMATE, sceneId: IDS.verse, animate: true }]);
      const invoke = jest.fn(async (): Promise<unknown> => undefined);
      const stop = initSidechainRefresh({ invoke, debounceMs: 10 });
      const bus = DomainEventBus.getInstance();
      const changed = (scope: string[]): void =>
        bus.emit(makeDomainEvent('core:document-changed', { projectId: PROJECT_REF_ID, seq: 9, fromSeq: 8, scope, actor: 'user', actors: ['user'], reason: 'intent' }));
      changed([`slot:${IDS.slotReverb}`]);
      bus.emit(makeDomainEvent('track:midi-written', { trackId: IDS.drums } as never));
      jest.advanceTimersByTime(50);
      expect(invoke).not.toHaveBeenCalled();
      changed([`clip:${IDS.clipDrums}:notes`]);
      jest.advanceTimersByTime(50);
      await Promise.resolve();
      expect(invoke).toHaveBeenCalledWith(ANIMATE, 'refreshAnimations', [IDS.verse], undefined);
      stop();
    } finally {
      jest.useRealTimers();
    }
    expect(mockGetDatabase).not.toHaveBeenCalled();
  });
});

describe('S-677 / D-527: setAnimation on a converted freeze flagged unrestorable', () => {
  it('is refused before anything is written: no panel record, no lift, no swap, no intent; the track stays frozen', async () => {
    uninstallFakeCore();
    for (const d of fake.project.decks as Array<{ scenes: Array<{ tracks: Array<Record<string, unknown>> }> }>) {
      for (const sc of d.scenes) {
        for (const t of sc.tracks) {
          if (t.id !== IDS.lead) continue;
          const chain = t.chain as Array<Record<string, unknown>>;
          const disabled = chain.filter((x) => x.enabled === true).map((x) => String(x.id));
          for (const x of chain) x.enabled = false;
          t.audioClips = [{ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1', source: `audio/${'cd'.repeat(32)}.wav`, rate: 48_000, startFrames: 0, offsetFrames: 0, lengthFrames: 384_000, gainDb: 0 }];
          t.meta = { ...(t.meta as Record<string, unknown>), 'app.freeze': { freezeHash: 'v1', wavSha: 'cd'.repeat(32), clipGainDb: 0, snapshot: { disabled }, frozenAt: '2026-11-10T10:00:00.000Z', unrestorable: [IDS.slotLeadSynth] } };
        }
      }
    }
    installFakeCore(fake);
    const submits = fake.submits().length;
    const e = await refusal('setAnimation', [IDS.verse, MOTION]);
    expect(e.code).toBe('VALIDATION_ERROR');
    expect(e.message).toMatch(/^Synth Lead is frozen on its v1 sound and Surge XT can't be fully restored; unfreeze it explicitly to add autopan animation/);
    expect(e.details).toEqual(expect.objectContaining({ reason: 'FREEZE_UNRESTORABLE', trackId: IDS.lead, plugins: ['Surge XT'] }));
    expect(dataWrites).toEqual([]); // no writeRecord
    expect(fake.hosting.filter((h) => h.method === 'plugin.setMotion' || h.method === 'track.unfreezeSwap' || h.method === 'track.freezeSwap')).toEqual([]);
    expect(fake.submits().length).toBe(submits);
    expect(trackOf(IDS.lead).meta['app.freeze']).toEqual(expect.objectContaining({ unrestorable: [IDS.slotLeadSynth] }));
    expect(trackOf(IDS.lead).audioClips).toHaveLength(1);
    expect(trackOf(IDS.lead).chain.every((x) => !x.enabled)).toBe(true);
  });
});
