/**
 * @jest-environment node
 *
 * S-573 (Steve, D-475: "The end goal is EVERY UI feature should be able to be controlled via an API ... if you find
 * something you want to test and isn't exposed via an API please add it on demand"): the next buttons of a core
 * project, through the registry (the HTTP / MCP / CLI door), each on the button's own path:
 *   - panel_create_track: the panel's createTrack in the ACTIVE scene (any other scene is refused, nothing sent);
 *   - dsl_set_drum_kit: the OWNING panel's setTrackDrumKit (an unowned track or a non-audio file is refused);
 *   - scene_add_track: one track.move into the scene (no legacy engine, no music DB);
 *   - the bus strip: dsl_bus_volume (fader, M, S as one call that lands whole or is put back), dsl_bus_sidechain,
 *     dsl_bus_motion, dsl_bus_set_fx clear (panelBus.destroy), dsl_bus_inspect listing Duck and Motion.
 * The legacy handlers never run; the legacy engine and the music DB are never touched (D-452).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('../../../services/plugin-scan-cache', () => {
  const surge = { pluginId: 'Surge XT', name: 'Surge XT', manufacturer: 'Surge Synth Team', type: 'vst3', category: 'Instrument' };
  return {
    pluginScanCache: {
      getInstrumentByPluginId: jest.fn(async (id: unknown) => (id === 'Surge XT' ? surge : undefined)),
      getInstrumentByName: jest.fn(async () => undefined),
      getByClassId: jest.fn(async () => undefined),
      getInstrumentPluginIdSet: jest.fn(async () => new Set(['Surge XT'])),
      getFxPluginIdSet: jest.fn(async () => new Set()),
      getFxByPluginId: jest.fn(async () => undefined),
      getAvailableFx: jest.fn(async () => []),
    },
  };
});
jest.mock('../../../services/core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));
/** Every invoke's (pluginId, method, sceneId): a sceneId repoints the panels' active scene in the real chain. */
const mockInvokes: Array<{ pluginId: string; method: string; sceneId: string | null | undefined }> = [];
jest.mock('../../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[], sceneId: string | null | undefined): Promise<unknown> => {
    mockInvokes.push({ pluginId, method, sceneId });
    const { dispatchCoreHostMethod } = jest.requireActual('../../../services/core-host-methods') as typeof import('../../../services/core-host-methods');
    const { PROJECT_REF_ID, IDS: ids } = jest.requireActual('../../../services/__tests__/fixtures/core-s3-transcripts') as typeof import('../../../services/__tests__/fixtures/core-s3-transcripts');
    const p = dispatchCoreHostMethod({ pluginId, activeSceneId: typeof sceneId === 'string' ? sceneId : ids.verse, projectRef: PROJECT_REF_ID }, method, args);
    if (p !== null) return p;
    throw new Error(`as-is host method ${method} is not served in this test`);
  },
}));

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { activeCoreDocument } from '../../../services/core-document-runtime';
import { findCoreScene, findCoreTrack } from '../../../services/core-document';
import { CORE_ONLY_TOOLS, CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { CORE_TOOL_HANDLERS } from '../core-tool-handlers';
import { CORE_UI_PARITY_TOOL_HANDLERS } from '../core-ui-parity-handlers';
import { dispatchCoreHostMethod } from '../../../services/core-host-methods';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../../../services/core-plugin-hosting';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { FakeHostingCore } from '../../../services/__tests__/fixtures/core-hosting-fake';
import { IDS, PROJECT_REF_ID } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { initSidechainRefresh } from '../../../services/sidechain-refresh-service';
import { DomainEventBus } from '../../../services/domain-event-bus';
import { makeDomainEvent } from '../../../../shared/types/domain-events';

const DRUM = '@signalsandsorcery/drum-generator';
const SYNTH = '@signalsandsorcery/synth-generator';

let fake: FakeHostingCore;
const registry = ToolRegistry.getInstance();

function registerTools(): void {
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    const def: ToolDefinition = {
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: async (): Promise<OperationResult> => {
        throw new Error(`the legacy handler of ${name} ran on a core project`);
      },
    };
    registry.register(def);
  }
}

const run = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });
const doc = () => activeCoreDocument()!.doc;
const verse = () => findCoreScene(doc().project, IDS.verse)!.scene;
const chorus = () => findCoreScene(doc().project, IDS.chorus)!.scene;
const drumBus = () => verse().buses.find((b) => verse().tracks.some((t) => t.busId === b.id && t.meta['app.owner'] === DRUM)) ?? null;

async function kit(name = 'Kit', role?: string): Promise<string> {
  const h = (await dispatchCoreHostMethod({ pluginId: DRUM, activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID }, 'createTrack', [{ name, loadSynth: false, ...(role ? { role } : {}) }])) as { id: string };
  return h.id;
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registerTools();
  fake = new FakeHostingCore();
  installFakeCore(fake);
  _setCoreHostingEngineForTests(async () => fake);
  _resetCoreHostingForTests();
  mockInvokes.length = 0;
});

afterEach(() => {
  uninstallFakeCore();
  _setCoreHostingEngineForTests(null);
  registry.clear();
  jest.restoreAllMocks();
});

describe('the ledger', () => {
  it('every S-573 tool is core-routed with its core handler; the two new tools are core-only', () => {
    for (const name of Object.keys(CORE_UI_PARITY_TOOL_HANDLERS)) {
      expect([name, classifyToolForCore(name)]).toEqual([name, { core: 'native', route: 'core' }]);
      expect(CORE_TOOL_HANDLERS[name]).toBe(CORE_UI_PARITY_TOOL_HANDLERS[name]);
    }
    expect(CORE_ONLY_TOOLS.has('scene_generate_contract')).toBe(true);
    expect(CORE_ONLY_TOOLS.has('panel_create_track')).toBe(true);
    expect(classifyToolForCore('project_create_new_engine')).toEqual({ core: 'native', route: 'as-is', why: 'lifecycle' });
  });
});

describe('panel_create_track', () => {
  it("runs the panel's createTrack in the active scene: an owned track in the document", async () => {
    const r = await run('panel_create_track', { panel: 'drums', name: 'Kick', role: 'kicks' });
    expect(r).toMatchObject({ success: true, changes: { name: 'Kick', panel: 'drums', pluginId: DRUM, sceneId: IDS.verse, role: 'kicks' } });
    const id = (r.changes as { trackId: string }).trackId;
    const t = findCoreTrack(doc().project, id)!;
    expect(t.scene.id).toBe(IDS.verse);
    expect(t.track.meta['app.owner']).toBe(DRUM);
    // the panel's active scene is passed unchanged (the active one), never another
    expect(mockInvokes).toEqual([{ pluginId: DRUM, method: 'createTrack', sceneId: IDS.verse }]);
  });

  it('refuses a scene that is not the active one, and bad options, before anything is sent', async () => {
    const n = fake.hosting.length + fake.submits().length;
    expect(await run('panel_create_track', { panel: 'drums', sceneId: IDS.chorus })).toMatchObject({ success: false, error: 'scene_not_active' });
    expect(await run('panel_create_track', { panel: 'drums', loadSynth: 'yes' })).toMatchObject({ success: false, error: 'bad_load_synth' });
    expect(await run('panel_create_track', { panel: 'nowhere' })).toMatchObject({ success: false, error: 'unknown_panel' });
    expect(mockInvokes).toEqual([]);
    expect(fake.hosting.length + fake.submits().length).toBe(n);
  });
});

describe('dsl_set_drum_kit', () => {
  it("runs the owning panel's kit picker (a sampler with the sound); no scene is passed to the invoke chain", async () => {
    const id = await kit('Kick');
    const wav = path.join(os.tmpdir(), `s573-kick-${process.pid}.wav`);
    fs.writeFileSync(wav, Buffer.alloc(64));
    try {
      mockInvokes.length = 0;
      const r = await run('dsl_set_drum_kit', { track: id, sample: wav });
      expect(r).toMatchObject({ success: true, action: 'dsl_set_drum_kit', changes: { trackId: id, sampleName: path.basename(wav), samplePath: wav } });
      expect(findCoreTrack(doc().project, id)!.track.chain[0]?.type).toBe('sampler');
      expect(fake.hostingOf('sampler.setSingleSound')).toEqual([expect.objectContaining({ trackId: id, samplePath: wav })]);
      expect(mockInvokes.filter((c) => c.method === 'setTrackDrumKit')).toEqual([{ pluginId: DRUM, method: 'setTrackDrumKit', sceneId: undefined }]);
    } finally {
      fs.rmSync(wav, { force: true });
    }
  });

  it('refuses a track no panel owns, a missing file and a non-audio file, before anything is sent', async () => {
    const n = fake.hosting.length;
    expect(await run('dsl_set_drum_kit', { track: 'Pad', sample: '/no/such.wav' })).toMatchObject({ success: false, action: 'dsl_set_drum_kit', error: 'track_not_owned' });
    const id = await kit('Kick');
    expect(await run('dsl_set_drum_kit', { track: id, sample: '/no/such/kick.wav' })).toMatchObject({ success: false, error: 'Sample path does not exist' });
    expect(await run('dsl_set_drum_kit', { track: id, sample: '/tmp/notes.txt' })).toMatchObject({ success: false, error: 'Unsupported file extension' });
    expect(fake.hostingOf('sampler.setSingleSound')).toEqual([]);
    expect(fake.hosting.length).toBeGreaterThanOrEqual(n);
  });
});

describe('scene_add_track', () => {
  it('moves a track into another scene with one track.move (off its bus); a track already there is left in place', async () => {
    const id = await kit('Mover');
    const r = await run('scene_add_track', { sceneId: IDS.chorus, trackId: id });
    expect(r).toMatchObject({ success: true, changes: { trackId: id, sceneId: IDS.chorus, fromSceneId: IDS.verse } });
    expect(chorus().tracks.some((t) => t.id === id && t.busId === null)).toBe(true);
    expect(verse().tracks.some((t) => t.id === id)).toBe(false);
    expect(fake.appSubmits().filter((s) => s.command === 'track.move')).toEqual([expect.objectContaining({ params: expect.objectContaining({ trackId: id, sceneId: IDS.chorus, busId: null }) })]);
    const again = await run('scene_add_track', { sceneId: IDS.chorus, trackId: id });
    expect(again).toMatchObject({ success: true, changes: { alreadyInScene: true } });
    expect(fake.appSubmits().filter((s) => s.command === 'track.move')).toHaveLength(1);
  });
});

describe('the bus strip', () => {
  it('dsl_bus_volume sets the fader, M and S on the bus it engages, in one undo step', async () => {
    await kit();
    const r = await run('dsl_bus_volume', { panel: 'drums', volumeDb: -6, muted: true, soloed: true });
    expect(r).toMatchObject({ success: true, changes: { engaged: true, volumeDb: -6, muted: true, soloed: true } });
    expect(drumBus()).toMatchObject({ levelDb: -6, muted: true, soloed: true });
    expect(fake.hostingOf('panelBus.setSolo')).toEqual([expect.objectContaining({ solo: true })]);
    // one tool call = one D26 group, whatever it sent
    const groups = new Set(fake.allGroups().slice(-5));
    expect(groups.size).toBe(1);
  });

  it('a field that fails puts the call back: a bus this call engaged is taken out; set fields go back', async () => {
    await kit();
    fake.failNextFacade = { method: 'panelBus.setMute', errorCode: 'INTERNAL_ERROR', error: 'boom' };
    const r = await run('dsl_bus_volume', { panel: 'drums', volumeDb: -9, muted: true });
    expect(r).toMatchObject({ success: false, error: 'bus_op_failed', message: expect.stringContaining('taken out again') });
    expect(drumBus()).toBeNull();
    expect((await run('dsl_bus_volume', { panel: 'drums', volumeDb: -3 })).success).toBe(true);
    fake.failNextFacade = { method: 'panelBus.setSolo', errorCode: 'INTERNAL_ERROR', error: 'boom' };
    const r2 = await run('dsl_bus_volume', { panel: 'drums', volumeDb: -12, soloed: true });
    expect(r2).toMatchObject({ success: false, message: expect.stringContaining('put back') });
    expect(drumBus()).toMatchObject({ levelDb: -3, soloed: false });
  });

  it('refuses a panel with no tracks in the scene (nothing to sum), creating nothing', async () => {
    const before = verse().buses.length;
    expect((await run('dsl_bus_volume', { panel: 'pads', volumeDb: -3 })).success).toBe(false);
    expect(verse().buses.length).toBe(before);
  });

  it('dsl_bus_sidechain: the Duck from the scene\'s kicks or a ghost grid; the read gives it back', async () => {
    await kit();
    const read = await run('dsl_bus_sidechain', { panel: 'drums' });
    expect(read).toMatchObject({ success: true, changes: { engaged: false, amount: 0 } });
    expect(drumBus()).toBeNull();
    const set = await run('dsl_bus_sidechain', { panel: 'drums', amount: 0.6, preset: 'hard', source: 'four-floor', length: '1/4' });
    expect(set).toMatchObject({ success: true, changes: { engaged: true, amount: 0.6, preset: 'hard', source: 'four-floor', length: '1/4' } });
    const sent = fake.hostingOf('panelBus.setSidechain')[0]!;
    // 4 bars of 4/4: a trigger every beat; the duck length of a quarter note
    expect(sent).toMatchObject({ amount: 0.6, presetId: 'hard', duckLengthQn: 1, loopLengthQn: 16 });
    expect((sent.onsetsQn as number[]).length).toBe(16);
    expect(drumBus()!.chain.some((s) => s.type === 'ducker')).toBe(true);
    // the Duck is hidden from the bus's effects (the legacy isHiddenBusPlugin)
    expect((await run('dsl_bus_inspect', { panel: 'drums' })).changes).toMatchObject({ fx: [], sidechain: { engaged: true, amount: 0.6, preset: 'hard' } });
    // kicks: the scene's kick-role tracks of OTHER panels (Drums, role drums, belongs to sas-bass)
    const kicks = await run('dsl_bus_sidechain', { panel: 'drums', source: 'kicks' });
    expect(kicks.success).toBe(true);
    expect(fake.hostingOf('panelBus.setSidechain')).toHaveLength(2);
    expect(drumBus()!.chain.filter((s) => s.type === 'ducker')).toHaveLength(1);
  });

  it('dsl_bus_motion: a preset over the bus\'s Motion (merge), the bar and loop sent; read back', async () => {
    await kit();
    const r = await run('dsl_bus_motion', { panel: 'drums', preset: 'wobble-1/8' });
    expect(r).toMatchObject({ success: true, changes: { engaged: true, amount: 0.8 } });
    expect(fake.hostingOf('panelBus.setMotion')[0]).toMatchObject({ amount: 0.8, barQn: 4, loopLengthQn: 16 });
    const again = await run('dsl_bus_motion', { panel: 'drums', amount: 0.3 });
    expect(again).toMatchObject({ success: true, changes: { amount: 0.3 } });
    // merge: the preset's rate kept
    expect(fake.hostingOf('panelBus.setMotion')[1]).toMatchObject({ amount: 0.3, rateQn: fake.hostingOf('panelBus.setMotion')[0]!.rateQn });
    expect(drumBus()!.chain.filter((s) => s.type === 'motion')).toHaveLength(1);
  });

  it('dsl_bus_set_fx clear disengages the bus: tracks back to the scene, the bus and its Duck gone (one batch)', async () => {
    const id = await kit();
    await run('dsl_bus_sidechain', { panel: 'drums', amount: 0.5 });
    expect(drumBus()).not.toBeNull();
    const r = await run('dsl_bus_set_fx', { panel: 'drums', action: 'clear' });
    expect(r).toMatchObject({ success: true, changes: { engaged: false } });
    expect(drumBus()).toBeNull();
    expect(findCoreTrack(doc().project, id)!.track.busId).toBeNull();
    expect(fake.hostingOf('panelBus.destroy')).toHaveLength(1);
    // nothing to clear: a no-op success
    expect((await run('dsl_bus_set_fx', { panel: 'drums', action: 'clear' })).success).toBe(true);
    expect(fake.hostingOf('panelBus.destroy')).toHaveLength(1);
  });

  it('bus writes pass the ACTIVE scene (unchanged) to the invoke chain', async () => {
    await kit();
    mockInvokes.length = 0;
    await run('dsl_bus_volume', { panel: 'drums', volumeDb: -2 });
    expect(mockInvokes.every((c) => c.sceneId === IDS.verse)).toBe(true);
  });
});

describe('the synth panel', () => {
  it('panel_create_track with loadSynth loads the instrument (Surge XT by default)', async () => {
    const r = await run('panel_create_track', { panel: 'synths', name: 'Lead', loadSynth: true });
    expect(r).toMatchObject({ success: true, changes: { pluginId: SYNTH, name: 'Lead' } });
    const id = (r.changes as { trackId: string }).trackId;
    expect(findCoreTrack(doc().project, id)!.track.chain.map((s) => s.type)).toEqual(['external']);
  });
});

describe('S-677: a bus Duck the copy converter carried keeps its literal onsets', () => {
  const LITERAL = { type: 'ducker', id: '55555555-5555-4555-8555-555555555555', enabled: true, amount: 0.75, preset: 'hard', onsetsTicks: [0, 48000, 48000, 96000], onsetVelocities: [1, 0.25, 0.5, 1], duckLengthTicks: 24000 };

  /** The Verse as stage B leaves a converted song: the Drum bus's Duck as v1 played it, its knobs in the scene meta. */
  function installConverted(): void {
    uninstallFakeCore();
    for (const d of fake.project.decks as Array<{ scenes: Array<Record<string, unknown>> }>) {
      for (const sc of d.scenes) {
        if (sc.id !== IDS.verse) continue;
        for (const t of sc.tracks as Array<Record<string, unknown>>) if (t.id === IDS.drums) t.meta = { ...(t.meta as object), 'app.owner': DRUM };
        for (const b of sc.buses as Array<Record<string, unknown>>) if (b.id === IDS.drumBus) b.chain = [{ ...LITERAL }];
        sc.meta = { ...(sc.meta as object), 'app.busDuck': { [IDS.drumBus]: { literalOnsets: true, source: 'four-floor', length: '1/8' } } };
      }
    }
    installFakeCore(fake);
  }
  const duck = (): Record<string, unknown> | undefined => verse().buses.find((b) => b.id === IDS.drumBus)?.chain.find((x) => x.type === 'ducker') as Record<string, unknown> | undefined;

  it("the panel's read gives v1's knobs from the document and writes nothing", async () => {
    installConverted();
    const before = fake.submits().length;
    const st = await dispatchCoreHostMethod({ pluginId: DRUM, activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID }, 'getPanelBusSidechain', [IDS.verse]);
    // (the hosting fake answers the model's `preset`, not C++'s `presetId`: the preset is not asserted here)
    expect(st).toMatchObject({ engaged: true, amount: 0.75, source: 'four-floor', length: '1/8' });
    expect(fake.submits().length).toBe(before);
  });

  it('a refresh does not change the onsets: a Duck carried over with its own times is never refreshed', async () => {
    installConverted();
    const onsets = JSON.stringify((duck() as { onsetsTicks: unknown }).onsetsTicks);
    jest.useFakeTimers();
    try {
      const invoke = jest.fn(async (): Promise<unknown> => undefined);
      const stop = initSidechainRefresh({ invoke, debounceMs: 10 });
      const bus = DomainEventBus.getInstance();
      bus.emit(makeDomainEvent('project:switched', { projectId: PROJECT_REF_ID } as never));
      bus.emit(makeDomainEvent('core:document-changed', { projectId: PROJECT_REF_ID, seq: 9, fromSeq: 8, scope: [`clip:${IDS.clipDrums}:notes`], actor: 'user', actors: ['user'], reason: 'intent' }));
      jest.advanceTimersByTime(50);
      await Promise.resolve();
      expect(invoke.mock.calls.some((c) => (c as unknown[])[1] === 'refreshPanelBusSidechain')).toBe(false);
      stop();
    } finally {
      jest.useRealTimers();
    }
    expect(fake.hostingOf('panelBus.setSidechain')).toEqual([]);
    expect(JSON.stringify((duck() as { onsetsTicks: unknown }).onsetsTicks)).toBe(onsets);
  });

  it('a Duck made here is refreshed after a note edit, for its own panel and scene', async () => {
    installConverted();
    for (const d of fake.project.decks as Array<{ scenes: Array<Record<string, unknown>> }>) {
      for (const sc of d.scenes) if (sc.id === IDS.verse) sc.meta = { ...(sc.meta as object), 'app.busDuck': { [IDS.drumBus]: { source: 'kicks', length: 'preset' } } };
    }
    uninstallFakeCore();
    installFakeCore(fake);
    jest.useFakeTimers();
    try {
      const invoke = jest.fn(async (): Promise<unknown> => undefined);
      const stop = initSidechainRefresh({ invoke, debounceMs: 10 });
      DomainEventBus.getInstance().emit(makeDomainEvent('core:document-changed', { projectId: PROJECT_REF_ID, seq: 9, fromSeq: 8, scope: [`clip:${IDS.clipDrums}:notes`], actor: 'user', actors: ['user'], reason: 'intent' }));
      jest.advanceTimersByTime(50);
      await Promise.resolve();
      expect(invoke.mock.calls.filter((c) => (c as unknown[])[1] === 'refreshPanelBusSidechain')).toEqual([[DRUM, 'refreshPanelBusSidechain', [IDS.verse], undefined]]);
      stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('S-679 LOW 1: the same knobs again send no meta write and warn nothing', async () => {
    installConverted();
    const warn = console.warn as unknown as jest.Mock;
    const args = { panel: 'drums', amount: 0.5, preset: 'classic', source: 'eighths', length: '1/4' };
    expect((await run('dsl_bus_sidechain', args)).success).toBe(true);
    const metaWrites = (): number => fake.appSubmits().filter((x) => x.command === 'meta.patch' && 'app.busDuck' in ((x.params as Record<string, unknown>).set as object)).length;
    expect(metaWrites()).toBe(1);
    expect((await run('dsl_bus_sidechain', { ...args, amount: 0.7 })).success).toBe(true);
    expect(fake.hostingOf('panelBus.setSidechain')).toHaveLength(2);
    expect(metaWrites()).toBe(1);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('not kept'))).toBe(false);
  });

  it('setting the Duck again re-derives the onsets and keeps the new knobs in the document, one undo step, no literal mark', async () => {
    installConverted();
    const r = await run('dsl_bus_sidechain', { panel: 'drums', amount: 0.5, preset: 'classic', source: 'eighths', length: '1/4' });
    expect(r.success).toBe(true);
    expect(fake.hostingOf('panelBus.setSidechain')).toHaveLength(1);
    expect(verse().meta['app.busDuck']).toEqual({ [IDS.drumBus]: { source: 'eighths', length: '1/4' } });
    const groups = fake.allGroups();
    expect(groups.length).toBeGreaterThanOrEqual(2);
    expect(new Set(groups.slice(-2)).size).toBe(1);
  });
});
