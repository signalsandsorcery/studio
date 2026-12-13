/**
 * @jest-environment node
 *
 * S-602 (the app half of S-599, ADR 0006 amendment D33): Animate's re-pushes are DERIVED writes on a core that names
 * `undo.stackSeq` (fixtures/core-derived-fake.ts answers as sas-engine-core l2-package 280f148+):
 *   - the acceptance test: a duck on the bass listening to the drums, a note edit on the drums, the refresh, an undo
 *     of the note edit: redo stays available (redoDepth 1) through the re-derive, and the duck follows the undone
 *     notes; redo, re-derive: the edited notes' onsets again;
 *   - A1: the user's edit is the blob; Ducker / Motion pushes of an edit stay on the stack, every lane write is
 *     derived (no basis); a refresh's every push is derived with `derivedBasis` = the document's `stackSeq`;
 *   - DERIVED_STALE: re-read and re-derived once, a second one dropped; DERIVED_WOULD_CREATE (an undone engage):
 *     skipped, never resurrected; DERIVED_LANE_OWNED: the user is told once, no retry, and setAnimation refuses a fade
 *     onto a hand-drawn lane before writing anything;
 *   - a core before S-599 (no stackSeq) gets exactly the S-592 writes.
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

import { dispatchCoreHostMethod, type CoreHostCall } from '../core-host-methods';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../core-plugin-hosting';
import { _setCoreAnimateLaneNoticeForTests, coreStackSeq, laneOwnedMessage } from '../core-animate';
import { registerCorePanelDataPort, type CorePanelDataCaller, type CorePanelDataPort, type CorePanelDataScope } from '../core-panel-data-port';
import { DERIVED_ACTOR, FakeDerivedCore, LANE_DERIVED } from './fixtures/core-derived-fake';
import { FakeAnimateCore } from './fixtures/core-animate-fake';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';
import { activeCoreDocument, peekCoreDocumentStore } from '../core-document-runtime';
import { findCoreTrack, type CoreTrack } from '../core-document';
import { IntentLog } from '../intent-log';
import { CORE_RESERVED_META_KEYS, isCoreReservedMetaKey, metaPatchIntent } from '../core-meta';
import { PluginError, type AnimationSpec } from '../../../shared/types/plugin-sdk.types';

const ANIMATE = '@signalsandsorcery/animate';

let fake: FakeDerivedCore;
const data = new Map<string, unknown>();
const notices: string[] = [];

function dataKey(c: CorePanelDataCaller, s: CorePanelDataScope, k: string): string {
  return `${c.pluginId}|${s.kind === 'scene' ? s.sceneId : 'project'}|${k}`;
}

const memoryPort: CorePanelDataPort = {
  get: async (c, s, k) => data.get(dataKey(c, s, k)) ?? null,
  getAll: async () => ({}),
  set: async (c, s, k, v) => {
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

/** The refresh the sidechain-refresh service sends (scene-explicit, no active scene). */
async function refresh(): Promise<void> {
  await run('refreshAnimations', [IDS.verse], { activeSceneId: null });
  await settle();
}

async function settle(): Promise<void> {
  await peekCoreDocumentStore()?.resync();
}

function trackOf(id: string): CoreTrack {
  const doc = activeCoreDocument()?.doc;
  const t = doc ? findCoreTrack(doc.project, id) : null;
  if (!t) throw new Error(`no track ${id}`);
  return t.track;
}

function undoState(): { depth: number; redoDepth: number; stackSeq?: number } {
  const u = activeCoreDocument()?.doc.undo;
  if (!u) throw new Error('no document');
  return u;
}

function spec(id: string, patch: Partial<AnimationSpec>): AnimationSpec {
  return { id, type: 'autopan', enabled: true, targets: [IDS.lead], params: { amount: 0.7 }, ...patch } as AnimationSpec;
}

const MOTION = spec('anim-motion', { type: 'autopan', targets: [IDS.lead], params: { amount: 0.7, rateQn: 4 } });
const DUCK = spec('anim-duck', { type: 'duck', targets: [IDS.bass], params: { amount: 0.6 }, listen: { sources: [IDS.drums], derive: 'midi-onsets' } });
const FADE = spec('anim-fade', { type: 'fade-out', targets: [IDS.lead2], params: { amount: 1, lengthBars: 2 } });

const NOTE = (qn: number): { start: number; dur: number; pitch: number; vel: number } => ({ start: qn * 48_000, dur: 12_000, pitch: 36, vel: 110 });
const O0 = [0, 2, 4, 6, 8, 10, 12, 14];
/** The user's note edit: the kick on beat 3 of bar 1 (qn 2) removed. */
const O1 = [0, 4, 6, 8, 10, 12, 14];

async function userEditsTheKick(): Promise<void> {
  const r = await fake.coreIntentSubmit({ command: 'clip.editNotes', params: { clipId: IDS.clipDrums, remove: [NOTE(2)], add: [] }, actor: 'user' });
  if (!r.ok) throw new Error(r.error);
  await settle();
}

async function userStep(undo: boolean): Promise<void> {
  const r = await fake.coreIntentStep(undo, { actor: 'user' });
  if (!r.ok) throw new Error(r.error);
  await settle();
}

function derivedSent(): Array<Record<string, unknown>> {
  return fake.animateCalls.filter((c) => c.params.derived === true).map((c) => c.params);
}

function install(f: FakeAnimateCore): void {
  f.clips.set(IDS.clipDrums, [0, 0, 2, 4, 6, 8, 10, 12, 14].map(NOTE));
  installFakeCore(f);
  _setCoreHostingEngineForTests(async () => f);
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockGetDatabase.mockClear();
  IntentLog.resetForTests();
  data.clear();
  notices.length = 0;
  fake = new FakeDerivedCore();
  install(fake);
  registerCorePanelDataPort(memoryPort);
  _resetCoreHostingForTests();
  _setCoreAnimateLaneNoticeForTests((name) => notices.push(name));
});

afterEach(() => {
  uninstallFakeCore();
  _setCoreHostingEngineForTests(null);
  registerCorePanelDataPort(null);
  _setCoreAnimateLaneNoticeForTests(null);
  jest.restoreAllMocks();
});

describe('the acceptance test (S-599 #12): undo a note edit on a duck\'s source; redo survives the re-derive', () => {
  it('duck -> note edit -> refresh -> undo -> re-derive (redoDepth 1, duck = undone notes) -> redo -> re-derive', async () => {
    await run('setAnimation', [IDS.verse, DUCK]);
    await settle();
    expect(fake.duckerOnsets(IDS.bass)).toEqual(O0);
    const engaged = undoState();

    await userEditsTheKick();
    await refresh();
    expect(fake.duckerOnsets(IDS.bass)).toEqual(O1);
    // the re-derive is off the stack: the note edit is the top step, nothing more
    expect(undoState()).toEqual(expect.objectContaining({ depth: engaged.depth + 1, redoDepth: 0 }));
    const afterEdit = derivedSent();
    expect(afterEdit).toEqual([expect.objectContaining({ trackId: IDS.bass, onsetsQn: O1, derived: true, derivedBasis: fake.stackSeq })]);

    await userStep(true);
    expect(undoState().redoDepth).toBe(1);
    // the undo reverted the notes only: the derived duck still holds the edited onsets until the re-derive
    expect(fake.duckerOnsets(IDS.bass)).toEqual(O1);
    await refresh();
    expect(fake.duckerOnsets(IDS.bass)).toEqual(O0);
    expect(undoState()).toEqual(expect.objectContaining({ depth: engaged.depth, redoDepth: 1 }));
    expect(fake.derivedCalls[fake.derivedCalls.length - 1]).toEqual(expect.objectContaining({ answer: 'applied' }));

    await userStep(false);
    expect(undoState().redoDepth).toBe(0);
    await refresh();
    expect(fake.duckerOnsets(IDS.bass)).toEqual(O1);
    // (the S4 fake's redo does not count its step back into `depth`; redoDepth is the claim)
    expect(undoState().redoDepth).toBe(0);
    expect(mockGetDatabase).not.toHaveBeenCalled();
  });

  it('every derived line is the core\'s class (core:derived) and leaves stackSeq where the user\'s step put it', async () => {
    await run('setAnimation', [IDS.verse, DUCK]);
    await userEditsTheKick();
    const seq = fake.stackSeq;
    await refresh();
    expect(fake.stackSeq).toBe(seq);
    expect(coreStackSeq()).toBe(seq);
    expect(DERIVED_ACTOR).toBe('core:derived');
  });
});

describe('A1: what is derived', () => {
  it('setAnimation: the duck (a slot in) stays on the user\'s step; no derived flag', async () => {
    await run('setAnimation', [IDS.verse, DUCK]);
    const sent = fake.animateOf('plugin.setSidechain');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.derived).toBeUndefined();
    expect(sent[0]?.derivedBasis).toBeUndefined();
  });

  it('setAnimation: a fade is a derived lane with no basis; the core marks the lane derived; undo of the blob keeps redo', async () => {
    await run('setAnimation', [IDS.verse, FADE]);
    await settle();
    const lane = fake.animateOf('track.setVolumeAutomation');
    expect(lane).toEqual([expect.objectContaining({ trackId: IDS.lead2, derived: true })]);
    expect(lane[0]?.derivedBasis).toBeUndefined();
    expect(trackOf(IDS.lead2).meta[LANE_DERIVED]).toBe(true);
    expect((trackOf(IDS.lead2).volumeAutomation ?? []).length).toBeGreaterThan(1);
  });

  it('removeAnimation clears a derived lane as a derived write (the key goes with it)', async () => {
    await run('setAnimation', [IDS.verse, FADE]);
    await settle();
    fake.animateCalls.length = 0;
    await run('removeAnimation', [IDS.verse, 'anim-fade']);
    await settle();
    expect(fake.animateOf('track.setVolumeAutomation')).toEqual([expect.objectContaining({ trackId: IDS.lead2, points: [], derived: true })]);
    expect(trackOf(IDS.lead2).volumeAutomation).toBeUndefined();
    expect(trackOf(IDS.lead2).meta[LANE_DERIVED]).toBeUndefined();
  });

  it('a refresh sends every push derived with the basis; a motion re-push changes nothing (accepted as a no-op)', async () => {
    await run('setAnimation', [IDS.verse, MOTION]);
    await run('setAnimation', [IDS.verse, DUCK]);
    await settle();
    fake.animateCalls.length = 0;
    await userEditsTheKick();
    await refresh();
    const sent = fake.animateCalls.map((c) => c.params);
    expect(sent.length).toBeGreaterThan(0);
    for (const p of sent) expect(p).toEqual(expect.objectContaining({ derived: true, derivedBasis: fake.stackSeq }));
    expect(fake.derivedCalls.find((c) => c.method === 'plugin.setMotion')?.answer).toBe('unchanged');
  });

  it('undo of an added fade: the re-derive empties the lane off the stack; redo puts the fade back', async () => {
    await run('setAnimation', [IDS.verse, FADE]);
    await settle();
    const withFade = (trackOf(IDS.lead2).volumeAutomation ?? []).length;
    // the blob write is the panel-data port's (memory here): undo it as the core's undo of that step would
    data.set(`${ANIMATE}|${IDS.verse}|animate`, { version: 1, animations: [] });
    await refresh();
    expect(trackOf(IDS.lead2).volumeAutomation).toBeUndefined();
    expect(fake.derivedCalls[fake.derivedCalls.length - 1]).toEqual(expect.objectContaining({ method: 'track.setVolumeAutomation', answer: 'applied' }));
    data.set(`${ANIMATE}|${IDS.verse}|animate`, { version: 1, animations: [FADE] });
    await refresh();
    expect((trackOf(IDS.lead2).volumeAutomation ?? []).length).toBe(withFade);
  });
});

describe('the refusals', () => {
  it('DERIVED_STALE: another step lands between the read and the push: re-read, re-derived once with the new basis', async () => {
    await run('setAnimation', [IDS.verse, DUCK]);
    await userEditsTheKick();
    fake.onNextDerived = (): void => {
      // another client's step (a rename) moves stackSeq under the refresh
      void fake.coreIntentSubmit({ command: 'track.rename', params: { trackId: IDS.lead, name: 'Lead X' }, actor: 'cli' });
    };
    await refresh();
    const answers = fake.derivedCalls.map((c) => c.answer);
    expect(answers).toEqual(['DERIVED_STALE', 'applied']);
    expect(fake.duckerOnsets(IDS.bass)).toEqual(O1);
    expect(fake.derivedCalls[1]?.params.derivedBasis).toBe(fake.stackSeq);
  });

  it('DERIVED_STALE twice: dropped, nothing thrown (the stack move has its own refresh)', async () => {
    await run('setAnimation', [IDS.verse, DUCK]);
    await userEditsTheKick();
    let n = 0;
    const bump = (): void => {
      n++;
      void fake.coreIntentSubmit({ command: 'track.rename', params: { trackId: IDS.lead, name: `Lead ${n}` }, actor: 'cli' });
      if (n < 2) fake.onNextDerived = bump;
    };
    fake.onNextDerived = bump;
    await expect(refresh()).resolves.toBeUndefined();
    expect(fake.derivedCalls.map((c) => c.answer)).toEqual(['DERIVED_STALE', 'DERIVED_STALE']);
    expect(fake.duckerOnsets(IDS.bass)).toEqual(O0);
  });

  it('DERIVED_WOULD_CREATE: the duck\'s slot is gone (an undone engage): the refresh skips, never re-creates it', async () => {
    await run('setAnimation', [IDS.verse, DUCK]);
    await settle();
    const t = (fake.project.decks as Array<{ scenes: Array<{ tracks: Array<Record<string, unknown>> }> }>)[0]?.scenes[0]?.tracks.find((x) => x.id === IDS.bass);
    if (t) t.chain = (t.chain as Array<{ type: string }>).filter((s) => s.type !== 'ducker');
    await settle();
    fake.animateCalls.length = 0;
    await userEditsTheKick();
    await refresh();
    // the app's view already shows no slot: nothing is sent at all; the core would refuse it anyway
    expect(fake.animateOf('plugin.setSidechain')).toEqual([]);
    expect(trackOf(IDS.bass).chain.some((s) => s.type === 'ducker')).toBe(false);
  });

  it('DERIVED_WOULD_CREATE from the core (the view lagged): skipped, no retry, no throw', async () => {
    await run('setAnimation', [IDS.verse, DUCK]);
    await settle();
    const t = (fake.project.decks as Array<{ scenes: Array<{ tracks: Array<Record<string, unknown>> }> }>)[0]?.scenes[0]?.tracks.find((x) => x.id === IDS.bass);
    if (t) t.chain = (t.chain as Array<{ type: string }>).filter((s) => s.type !== 'ducker');
    fake.clips.set(IDS.clipDrums, [0, 4].map(NOTE));
    // no settle: the store still shows the Ducker
    await run('refreshAnimations', [IDS.verse], { activeSceneId: null });
    expect(fake.derivedCalls.map((c) => c.answer)).toEqual(['DERIVED_WOULD_CREATE']);
  });

  it('DERIVED_LANE_OWNED: the user drew the lane after the fade: the refresh leaves it, tells the user once, no retry', async () => {
    await run('setAnimation', [IDS.verse, FADE]);
    await settle();
    // the user draws the lane by hand (a user write clears the key)
    const r = await fake.coreIntentSubmit({ command: 'mix.setVolumeAutomation', params: { strip: IDS.lead2, points: [{ time: 0, db: -3 }, { time: 4, db: -9 }] }, actor: 'user' });
    expect(r.ok).toBe(true);
    await settle();
    expect(trackOf(IDS.lead2).meta[LANE_DERIVED]).toBeUndefined();
    fake.animateCalls.length = 0;
    await refresh();
    await refresh();
    // the app knows the lane is the user's: nothing is sent, the hand-drawn lane stays, one notice
    expect(fake.animateOf('track.setVolumeAutomation')).toEqual([]);
    expect(trackOf(IDS.lead2).volumeAutomation).toEqual([{ time: 0, db: Math.fround(-3) }, { time: 4, db: Math.fround(-9) }]);
    expect(notices).toEqual(['Synth Lead 2']);
  });

  it('DERIVED_LANE_OWNED from the core (the view lagged): no retry, the user is told', async () => {
    await run('setAnimation', [IDS.verse, FADE]);
    await settle();
    const t = (fake.project.decks as Array<{ scenes: Array<{ tracks: Array<Record<string, unknown>> }> }>)[0]?.scenes[0]?.tracks.find((x) => x.id === IDS.lead2);
    if (t) {
      t.volumeAutomation = [{ time: 0, db: -6 }];
      delete (t.meta as Record<string, unknown>)[LANE_DERIVED];
    }
    // the fade's record moved too (so the lane the app wants differs from the one its lagging view shows)
    data.set(`${ANIMATE}|${IDS.verse}|animate`, { version: 1, animations: [{ ...FADE, params: { amount: 1, lengthBars: 1 } }] });
    fake.animateCalls.length = 0;
    fake.derivedCalls.length = 0;
    await run('refreshAnimations', [IDS.verse], { activeSceneId: null });
    expect(fake.derivedCalls.filter((c) => c.method === 'track.setVolumeAutomation').map((c) => c.answer)).toEqual(['DERIVED_LANE_OWNED']);
    expect(notices).toEqual(['Synth Lead 2']);
  });

  it('setAnimation refuses a fade onto a hand-drawn lane before anything is written (the card shows why)', async () => {
    const t = (fake.project.decks as Array<{ scenes: Array<{ tracks: Array<Record<string, unknown>> }> }>)[0]?.scenes[0]?.tracks.find((x) => x.id === IDS.lead2);
    if (t) t.volumeAutomation = [{ time: 0, db: -6 }, { time: 2, db: 0 }];
    await settle();
    let err: unknown = null;
    try {
      await run('setAnimation', [IDS.verse, FADE]);
    } catch (e: unknown) {
      err = e;
    }
    expect(err).toBeInstanceOf(PluginError);
    expect((err as PluginError).code).toBe('VALIDATION_ERROR');
    expect((err as PluginError).message).toBe(
      `"Synth Lead 2" has volume automation Animate did not write here (hand-drawn, or carried over from the old engine); Animate leaves it as it is. Clear the track's volume automation to let Animate manage it.`
    );
    expect(laneOwnedMessage('Synth Lead 2')).toBe((err as PluginError).message);
    expect(fake.animateCalls).toEqual([]);
    expect(data.get(`${ANIMATE}|${IDS.verse}|animate`)).toBeUndefined();
  });

  it('removing a fade never clears a lane the user drew since', async () => {
    await run('setAnimation', [IDS.verse, FADE]);
    await settle();
    await fake.coreIntentSubmit({ command: 'mix.setVolumeAutomation', params: { strip: IDS.lead2, points: [{ time: 1, db: -2 }] }, actor: 'user' });
    await settle();
    fake.animateCalls.length = 0;
    await run('removeAnimation', [IDS.verse, 'anim-fade']);
    await settle();
    expect(fake.animateOf('track.setVolumeAutomation')).toEqual([]);
    expect(trackOf(IDS.lead2).volumeAutomation).toEqual([{ time: 1, db: Math.fround(-2) }]);
    expect(notices).toEqual([]);
  });
});

describe('a core before S-599 (no stackSeq): the S-592 writes, unchanged', () => {
  it('sends no derived flag on the user\'s edit or the refresh', async () => {
    uninstallFakeCore();
    const old = new FakeAnimateCore();
    install(old);
    _resetCoreHostingForTests();
    expect(coreStackSeq()).toBeNull();
    await run('setAnimation', [IDS.verse, DUCK]);
    await run('setAnimation', [IDS.verse, FADE]);
    old.clips.set(IDS.clipDrums, [0, 4].map(NOTE));
    await peekCoreDocumentStore()?.resync();
    await run('refreshAnimations', [IDS.verse], { activeSceneId: null });
    expect(old.animateCalls.length).toBeGreaterThan(2);
    for (const c of old.animateCalls) {
      expect(c.params.derived).toBeUndefined();
      expect(c.params.derivedBasis).toBeUndefined();
    }
  });
});

describe('the lane key is the core\'s', () => {
  it('app.sasLaneDerived is reserved: a client meta patch naming it is refused before anything is sent', () => {
    expect(CORE_RESERVED_META_KEYS).toContain(LANE_DERIVED);
    expect(isCoreReservedMetaKey(LANE_DERIVED)).toBe(true);
    expect(metaPatchIntent({ kind: 'track', id: IDS.lead }, { [LANE_DERIVED]: true }).ok).toBe(false);
    expect(metaPatchIntent({ kind: 'track', id: IDS.lead }, {}, [LANE_DERIVED]).ok).toBe(false);
  });

  it('the snapshot parser reads undo.stackSeq', () => {
    expect(undoState().stackSeq).toBe(fake.stackSeq);
  });
});
