/**
 * @jest-environment node
 *
 * S-639 B6 (D-499 headless parity): the drum and instrument panels' plugin skills on a project of the engine core,
 * driven through the registry with no UI. On core each skill's handler runs with the core skill host
 * (core-skill-host.ts): every host call takes the panel door (`invokePluginHostMethod`, recorded here; the door's core
 * handlers are their own suites' subject), never the direct PluginHostImpl, never the music DB or the legacy engine
 * (D-452, D-488). A legacy-engine project still hands the skill the direct host; drum_fills is served since S-740 (its own
 * suite: core-drum-fills.s639); unknown skills stay refused; a read-only document refuses up front; a project switch mid-skill refuses every later call.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn(), on: jest.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => '/nonexistent', getVersion: () => '0.0.0-test', getName: () => 'sas-test', isPackaged: false, getAppPath: () => '/nonexistent' },
}));

type Json = Record<string, unknown>;
/** The panel door: every host call (with the scene it named), and what the panel answers (an Error: a refusal). */
const mockDoor: { calls: Array<{ pluginId: string; method: string; args: unknown[]; sceneId: unknown; group?: string; opts?: unknown }>; answer: (method: string, args: unknown[]) => unknown } = {
  calls: [],
  answer: () => undefined,
};
jest.mock('../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[], sceneId: unknown, opts?: unknown): Promise<unknown> => {
    const { currentCoreWrite: write } = jest.requireActual<typeof import('../core-write-context')>('../core-write-context');
    mockDoor.calls.push({ pluginId, method, args, sceneId, group: write()?.group, opts });
    const a = mockDoor.answer(method, args);
    if (a instanceof Error) throw a;
    return a;
  },
}));

import type { GeneratorPlugin, PluginHost, PluginManifest, PluginSkill } from '../../../shared/types/plugin-sdk.types';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { PluginRegistry } from '../plugin-registry';
import { ToolRegistry } from '../tool-registry';
import { IntentLog } from '../intent-log';
import { setCurrentCoreProject } from '../core-project-state';
import { installFakeCore, uninstallFakeCore, coreState, FakeCore } from './fixtures/core-s4-fake-core';
import { IDS } from './fixtures/core-s3-transcripts';
import { CORE_SERVED_PLUGIN_SKILLS, classifyToolForCore } from '../../tools/tool-core-classification';
import { classifyHostMethodForCore } from '../plugin-host-core-classification';
import { currentCoreWrite } from '../core-write-context';

const DRUM = '@signalsandsorcery/drum-generator';
const INSTRUMENT = '@signalsandsorcery/instrument-generator';
const tool = (pluginId: string, skill: string): string => `plugin:${pluginId}:${skill}`;

const DRUM_LLM = JSON.stringify({ notes: [{ pitch: 38, startBeat: 0, durationBeats: 0.25, velocity: 110 }], role: 'kick' });
const INSTRUMENT_LLM = JSON.stringify({ notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 96 }], category: 'plucks' });

/** What the panels answer at the door (the shapes plugin-skill-handlers.test.ts's host gives). */
function panelAnswer(llm: { content: string }): (method: string, args: unknown[]) => unknown {
  return (method: string, args: unknown[]): unknown => {
    switch (method) {
      case 'getSamplePackRoot': return '/fake/root';
      case 'listAudioFiles': return ['/fake/root/kick/k1.wav', '/fake/root/plucks/p1.wav', '/fake/root/plucks/p2.wav'];
      case 'readTextFile': return null;
      case 'createTrack': return { id: 'core-new', name: (args[0] as Json).name ?? 'track', dbId: 'core-new' };
      case 'getMusicalContext': return { key: 'C', mode: 'minor', bpm: 120, bars: 4, genre: null, timeSignature: '4/4', chordProgression: [], contractPrompt: null };
      case 'getPluginTracks': return [];
      case 'getGenerationContext': return { chordProgression: { key: { tonic: 'C', mode: 'minor' }, chordsWithTiming: [], genre: null }, concurrentTracks: [] };
      case 'generateWithLLM': return { content: llm.content, tokensUsed: 10, model: 'test' };
      case 'postProcessMidi': return args[0];
      case 'writeMidiClip': return {};
      default: return undefined;
    }
  };
}

/** The direct PluginHostImpl stand-in: on core none of it may run (each method throws); getActiveSceneId too. */
const DIRECT_METHODS = ['getActiveSceneId', 'getAllSceneData', 'getGenerationContext', 'getMusicalContext', 'getPluginTracks', 'createTrack', 'deleteTrack', 'generateWithLLM', 'getSamplePackRoot', 'postProcessMidi', 'setSceneData', 'getSceneData', 'deleteSceneData', 'setTrackDrumKit', 'setTrackRole', 'writeMidiClip', 'setTrackInstrumentSampler', 'listAudioFiles', 'readTextFile', 'clearMidi'];
/** The scene the panel's renderer last named on the direct host (its host state; reading it is allowed, M2). */
let directScene: string | null = null;
function directHost(): { host: PluginHost; called: string[] } {
  const called: string[] = [];
  const host: Json = {};
  for (const m of DIRECT_METHODS) host[m] = (): never => { called.push(m); throw new Error(`the direct host's ${m} ran`); };
  host.getActiveSceneId = (): string | null => directScene;
  return { host: host as unknown as PluginHost, called };
}

function plugin(id: string, skills: string[]): GeneratorPlugin {
  return {
    id, displayName: id, version: '1.0.0', description: id, generatorType: 'midi',
    activate: async (): Promise<void> => undefined,
    deactivate: async (): Promise<void> => undefined,
    getUIComponent: (() => () => null) as unknown as GeneratorPlugin['getUIComponent'],
    getSettingsSchema: (() => null) as unknown as GeneratorPlugin['getSettingsSchema'],
    getSkills: (): PluginSkill[] => skills.map((s) => ({ id: s, description: s, inputSchema: { type: 'object' } })),
  };
}
const manifest = (id: string): PluginManifest => ({ id, displayName: id, version: '1.0.0', description: id, generatorType: 'midi', main: 'index.js' });

class OwnedFake extends FakeCore {
  setMeter(sceneId: string, num: number, den: number): void { (this.scene(sceneId) as Json).meter = { num, den }; }
  own(trackId: string, meta: Json): void {
    const t = this.track(trackId);
    if (!t) throw new Error(`no track ${trackId}`);
    (t.track as Json).meta = meta;
  }
}

const registry = ToolRegistry.getInstance();
const plugins = PluginRegistry.getInstance();
let direct: ReturnType<typeof directHost>;
let fake: OwnedFake;

async function activate(host: PluginHost): Promise<void> {
  plugins.clear();
  plugins.register(plugin(DRUM, ['generate_drums', 'shuffle_drum_sample', 'drum_fills']), manifest(DRUM));
  plugins.register(plugin(INSTRUMENT, ['generate_instrument', 'shuffle_instrument']), manifest(INSTRUMENT));
  await plugins.activate(DRUM, host);
  await plugins.activate(INSTRUMENT, host);
}

const run = (name: string, params: Json = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'agent' });
const methods = (): string[] => mockDoor.calls.map((c) => c.method);

beforeEach(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registry.clear();
  directScene = null;
  fake = new OwnedFake();
  fake.own(IDS.lead, { 'app.owner': DRUM, 'app.role': 'kick' });
  fake.own(IDS.lead2, { 'app.owner': INSTRUMENT, 'app.role': 'plucks' });
  installFakeCore(fake);
  mockDoor.calls = [];
  mockDoor.answer = panelAnswer({ content: DRUM_LLM });
  direct = directHost();
  await activate(direct.host);
});

afterEach(() => {
  uninstallFakeCore();
  registry.clear();
  plugins.clear();
  jest.restoreAllMocks();
});

describe('the ledger', () => {
  it('serves drum, instrument, text-to-voice and stems skills; retired and unknown skills stay refused', () => {
    expect([...CORE_SERVED_PLUGIN_SKILLS].sort()).toEqual([
      tool(DRUM, 'generate_drums'), tool(DRUM, 'shuffle_drum_sample'), tool(DRUM, 'drum_fills'), tool(INSTRUMENT, 'generate_instrument'), tool(INSTRUMENT, 'shuffle_instrument'),
      tool('@signalsandsorcery/text2voice-generator', 'render_vocal_line'),
      tool('@signalsandsorcery/stems', 'generate_texture'),
    ].sort());
    for (const t of CORE_SERVED_PLUGIN_SKILLS) expect(classifyToolForCore(t)).toEqual({ core: 'native', route: 'as-is', why: 'panel-host' });
    for (const t of ['plugin:sas-drum:shuffle', tool('@signalsandsorcery/synthv-generator', 'write_song_lyrics')]) {
      expect(classifyToolForCore(t)).toEqual({ core: 'unsupported', family: 'plugin-hosting' });
    }
  });

});

describe('the skills on a core project, through the panel door', () => {
  afterEach(() => {
    expect(direct.called).toEqual([]);
  });

  it('generate_drums: every host call is the drum panel\'s door call in the active scene; the legacy reply', async () => {
    const r = await run(tool(DRUM, 'generate_drums'), { prompt: 'four on the floor', name: 'Kick 2' });
    expect(r).toMatchObject({ success: true, changes: { trackId: 'core-new', trackName: 'Kick 2', role: 'kick', noteCount: 1, samplePath: '/fake/root/kick/k1.wav' } });
    expect(mockDoor.calls.every((c) => c.pluginId === DRUM && c.sceneId === IDS.verse)).toBe(true);
    expect(methods()).toEqual(expect.arrayContaining(['getSamplePackRoot', 'listAudioFiles', 'createTrack', 'getMusicalContext', 'generateWithLLM', 'postProcessMidi', 'writeMidiClip', 'setTrackRole', 'setTrackDrumKit']));
    expect(mockDoor.calls.find((c) => c.method === 'createTrack')?.args).toEqual([{ name: 'Kick 2' }]);
    expect(mockDoor.calls.find((c) => c.method === 'setTrackRole')?.args).toEqual(['core-new', 'kick']);
    expect(mockDoor.calls.find((c) => c.method === 'setTrackDrumKit')?.args).toEqual(['core-new', { samplePath: '/fake/root/kick/k1.wav' }]);
  });

  it('generate_drums: a failed generation rolls the track back through the door', async () => {
    mockDoor.answer = panelAnswer({ content: '{"notes":[]}' });
    const r = await run(tool(DRUM, 'generate_drums'), { prompt: 'a beat' });
    expect(r.success).toBe(false);
    expect(mockDoor.calls.find((c) => c.method === 'deleteTrack')?.args).toEqual(['core-new']);
    expect(methods()).not.toContain('writeMidiClip');
  });

  it('generate_instrument: the instrument panel creates, writes and loads a sampler through the door', async () => {
    mockDoor.answer = panelAnswer({ content: INSTRUMENT_LLM });
    const r = await run(tool(INSTRUMENT, 'generate_instrument'), { prompt: 'a pluck arp' });
    expect(r).toMatchObject({ success: true, changes: { category: 'plucks' } });
    expect(mockDoor.calls.every((c) => c.pluginId === INSTRUMENT)).toBe(true);
    expect(mockDoor.calls.find((c) => c.method === 'setTrackRole')?.args).toEqual(['core-new', 'plucks']);
    expect(mockDoor.calls.find((c) => c.method === 'setTrackInstrumentSampler')?.args).toEqual(['core-new', expect.objectContaining({ zones: expect.any(Array) })]);
    expect(methods()).toContain('writeMidiClip');
  });

  it('shuffle_drum_sample: resolves the selector and the role from the document, loads a sample through the door', async () => {
    const r = await run(tool(DRUM, 'shuffle_drum_sample'), { track: IDS.lead });
    expect(r).toMatchObject({ success: true });
    expect(mockDoor.calls.find((c) => c.method === 'setTrackDrumKit')).toMatchObject({ pluginId: DRUM, args: [IDS.lead, { samplePath: '/fake/root/kick/k1.wav' }] });
  });

  it('shuffle_instrument: resolves the selector and the category from the document, loads an instrument through the door', async () => {
    const r = await run(tool(INSTRUMENT, 'shuffle_instrument'), { track: IDS.lead2 });
    expect(r).toMatchObject({ success: true, changes: { trackId: IDS.lead2, category: 'plucks' } });
    expect(mockDoor.calls.find((c) => c.method === 'setTrackInstrumentSampler')).toMatchObject({ pluginId: INSTRUMENT, args: [IDS.lead2, expect.objectContaining({ zones: expect.any(Array) })] });
  });

  /** The panel's scene data, kept between calls; the kick folder holds `kicks`. */
  function keepSceneData(kicks: string[]): Map<string, unknown> {
    const data = new Map<string, unknown>();
    const base = panelAnswer({ content: DRUM_LLM });
    mockDoor.answer = (method, args): unknown => {
      const key = `${String(args[0])}/${String(args[1])}`;
      if (method === 'listAudioFiles') return [...kicks, ...[1, 2, 3].map((n) => `/fake/plucks3/plucks/p${n}.wav`)];
      if (method === 'getActiveSceneId') return IDS.verse;
      if (method === 'getSamplePackRoot') return '/fake/plucks3';
      if (method === 'getSceneData') return data.get(key) ?? null;
      if (method === 'setSceneData') { data.set(key, args[2]); return undefined; }
      if (method === 'setTrackDrumKit') data.set(`${IDS.verse}/track:${String(args[0])}:samplePath`, (args[1] as { samplePath: string }).samplePath);
      return base(method, args);
    };
    return data;
  }
  type Saved = { entries: { descriptor: unknown; label: string }[]; cursor: number };

  it('shuffle_drum_sample: never the sample that plays, every other one before a repeat, each in the panel\'s history', async () => {
    const kicks = ['/fake/root/kick/k_1.wav', '/fake/root/kick/k2.wav', '/fake/root/kick/k3.wav'];
    const data = keepSceneData(kicks);
    data.set(`${IDS.verse}/track:${IDS.lead}:samplePath`, kicks[0]);
    const heard = [kicks[0]];
    for (let i = 0; i < 12; i++) {
      const r = await run(tool(DRUM, 'shuffle_drum_sample'), { track: IDS.lead });
      expect(r.success).toBe(true);
      const now = String(r.changes?.samplePath);
      expect(now).not.toBe(heard[heard.length - 1]);
      heard.push(now);
    }
    expect(new Set(heard.slice(0, 3))).toEqual(new Set(kicks));
    const saved = data.get(`${IDS.verse}/track:${IDS.lead}:soundHistory`) as Saved;
    expect(saved.entries.map((e) => e.descriptor)).toEqual(heard);
    expect(saved.entries[0].label).toBe('k 1');
    expect(saved.cursor).toBe(12);
  });

  it('shuffle_drum_sample: the only sample stays and the reply says so', async () => {
    const data = keepSceneData(['/fake/root/kick/k1.wav']);
    data.set(`${IDS.verse}/track:${IDS.lead}:samplePath`, '/fake/root/kick/k1.wav');
    const r = await run(tool(DRUM, 'shuffle_drum_sample'), { track: IDS.lead });
    expect(r).toMatchObject({ success: false, remediation: { category: 'unsupported_value' } });
    expect(methods()).not.toContain('setTrackDrumKit');
  });

  it('shuffle_instrument: never the instrument that plays, and its zones are in the panel\'s history', async () => {
    const data = keepSceneData([]);
    const heard: string[] = [];
    for (let i = 0; i < 8; i++) {
      const r = await run(tool(INSTRUMENT, 'shuffle_instrument'), { track: IDS.lead2 });
      expect(r.success).toBe(true);
      const saved = data.get(`${IDS.verse}/track:${IDS.lead2}:soundHistory`) as Saved;
      const now = saved.entries[saved.cursor].descriptor as { instrumentId: string; zones: unknown[] };
      expect(now.zones.length).toBeGreaterThan(0);
      expect(now.instrumentId).not.toBe(heard[heard.length - 1]);
      heard.push(now.instrumentId);
    }
    expect(new Set(heard.slice(0, 3)).size).toBe(3);
  });

  it('generate_instrument: saves which instrument plays, so the next shuffle leaves it out', async () => {
    const data = keepSceneData([]);
    const answer = mockDoor.answer;
    mockDoor.answer = (method, args): unknown => (method === 'generateWithLLM' ? { content: INSTRUMENT_LLM } : answer(method, args));
    const r = await run(tool(INSTRUMENT, 'generate_instrument'), { prompt: 'a pluck arp' });
    expect(r.success).toBe(true);
    const saved = data.get(`${IDS.verse}/track:core-new:soundHistory`) as Saved;
    expect(saved.entries.map((e) => e.label)).toEqual([r.changes?.instrument]);
  });

  it('an ambiguous selector answers the resolver\'s clarification from the document (no door write)', async () => {
    // 'Lead' is in two names ('Synth Lead', 'Synth Lead 2') and is neither's exact name.
    const r = await run(tool(DRUM, 'shuffle_drum_sample'), { track: 'Lead' });
    expect(r).toMatchObject({ success: false, remediation: { category: 'clarification_needed' } });
    expect(methods()).toEqual([]);
  });

  it('an exact track name is not ambiguous, though a longer name starts with it', async () => {
    // The order is id, exact name, then everything else: 'Synth Lead' names one track, not 'Synth Lead 2' as well.
    const r = await run(tool(DRUM, 'shuffle_drum_sample'), { track: 'Synth Lead' });
    expect(r).toMatchObject({ success: true });
    expect(mockDoor.calls.find((c) => c.method === 'setTrackDrumKit')?.args[0]).toBe(IDS.lead);
  });

  it('a role read from the document with no kit folder answers the refusal, no door write (no DB)', async () => {
    const r = await run(tool(DRUM, 'shuffle_drum_sample'), { track: 'Bass' });
    // Bass's insert role is 'bass' (the document's): the kit has no bass folder
    expect(r.success).toBe(false);
    expect(methods()).not.toContain('setTrackDrumKit');
  });

  it('a read-only document refuses every served skill up front', async () => {
    setCurrentCoreProject(coreState({ readOnly: true, mode: 'readOnly' as never, readOnlyWhy: 'upgradeCommitFailed' }));
    const r = await run(tool(DRUM, 'generate_drums'), { prompt: 'a beat' });
    expect(r.success).toBe(false);
    expect(mockDoor.calls).toEqual([]);
  });

  it('a project switch mid-skill refuses every later call, the rollback included', async () => {
    const base = panelAnswer({ content: DRUM_LLM });
    mockDoor.answer = (method: string, args: unknown[]): unknown => {
      if (method === 'generateWithLLM') setCurrentCoreProject(coreState({ openedAt: 99 })); // a reopen
      return base(method, args);
    };
    const r = await run(tool(DRUM, 'generate_drums'), { prompt: 'a beat' });
    expect(r.success).toBe(false);
    expect(methods()).toContain('generateWithLLM');
    const after = methods().slice(methods().indexOf('generateWithLLM') + 1);
    expect(after).toEqual([]);
  });
});

describe('S-639 B6 red team folds', () => {
  afterEach(() => {
    expect(direct.called).toEqual([]);
  });
  const SKILL_RUNS: Array<[string, Json, string]> = [
    [tool(DRUM, 'generate_drums'), { prompt: 'a beat' }, DRUM_LLM],
    [tool(DRUM, 'shuffle_drum_sample'), { track: IDS.lead }, DRUM_LLM],
    [tool(INSTRUMENT, 'generate_instrument'), { prompt: 'a pluck arp' }, INSTRUMENT_LLM],
    [tool(INSTRUMENT, 'shuffle_instrument'), { track: IDS.lead2 }, INSTRUMENT_LLM],
  ];

  it('L2/L3/M1: every door call of the four skills is core-served, one write group per skill call, the slow-method lock rule asked for', async () => {
    for (const [name, params, llm] of SKILL_RUNS) {
      mockDoor.calls = [];
      mockDoor.answer = panelAnswer({ content: llm });
      const r = await run(name, params);
      expect(r.success).toBe(true);
      expect(mockDoor.calls.length).toBeGreaterThan(0);
      for (const c of mockDoor.calls) expect([c.method, classifyHostMethodForCore(c.method).core]).not.toEqual([c.method, 'unsupported']);
      const groups = new Set(mockDoor.calls.map((c) => c.group));
      expect(groups.size).toBe(1);
      expect([...groups][0]).toMatch(/^plan:/);
      expect(mockDoor.calls.every((c) => (c.opts as Json | undefined)?.unlockedSlowMethods === true)).toBe(true);
    }
    expect(currentCoreWrite()).toBeUndefined();
  });

  it("M2: the skill targets the panel's own scene when the document holds it (no repoint), else loop-a's", async () => {
    directScene = IDS.chorus;
    await run(tool(DRUM, 'generate_drums'), { prompt: 'a beat' });
    expect(mockDoor.calls.every((c) => c.sceneId === IDS.chorus)).toBe(true);
    mockDoor.calls = []; directScene = 'not-a-scene-of-this-project';
    await run(tool(DRUM, 'generate_drums'), { prompt: 'a beat' });
    expect(mockDoor.calls.every((c) => c.sceneId === IDS.verse)).toBe(true);
  });

  it('L1: hat interplay runs on a normal scene and is skipped on a transition scene (isTransitionScene on core)', async () => {
    const HAT_LLM = JSON.stringify({ notes: [{ pitch: 42, startBeat: 0, durationBeats: 0.25, velocity: 90 }], role: 'hat-closed' });
    const base = panelAnswer({ content: HAT_LLM });
    mockDoor.answer = (method, args) => (method === 'listAudioFiles' ? ['/fake/root/hat-closed/h1.wav', '/fake/root/kick/k1.wav'] : method === 'getAllSceneData' ? {} : base(method, args));
    const hatWrites = (): unknown[] => mockDoor.calls.filter((c) => c.method === 'setSceneData' && String(c.args[1]).toLowerCase().includes('hat'));
    expect(await run(tool(DRUM, 'generate_drums'), { prompt: 'closed hats' })).toMatchObject({ success: true, changes: { role: 'hat-closed' } });
    expect(hatWrites().length).toBeGreaterThan(0);
    mockDoor.calls = []; directScene = IDS.transition;
    expect(await run(tool(DRUM, 'generate_drums'), { prompt: 'closed hats' })).toMatchObject({ success: true, changes: { role: 'hat-closed' } });
    expect(mockDoor.calls.every((c) => c.sceneId === IDS.transition)).toBe(true);
    expect(hatWrites()).toEqual([]);
  });

  it('L1: a 6/8 scene against an undeclared (4/4-only) manifest is refused by the meter gate before any door call', async () => {
    fake.setMeter(IDS.verse, 6, 8); installFakeCore(fake);
    const r = await run(tool(DRUM, 'generate_drums'), { prompt: 'a beat' });
    expect(r).toMatchObject({ success: false, message: expect.stringContaining('6/8'), remediation: { category: 'unsupported_value' } });
    expect(mockDoor.calls).toEqual([]);
  });

  it('L5: a project change mid-skill answers operation_cancelled and names the track it may have left', async () => {
    const base = panelAnswer({ content: DRUM_LLM });
    mockDoor.answer = (method: string, args: unknown[]): unknown => {
      if (method === 'generateWithLLM') setCurrentCoreProject(coreState({ openedAt: 99 }));
      return base(method, args);
    };
    const r = await run(tool(DRUM, 'generate_drums'), { prompt: 'a beat' });
    expect(r).toMatchObject({ success: false, error: 'operation_cancelled', changes: { createdTrackIds: ['core-new'], leftoverTracks: expect.any(String) } });
    expect(methods()).not.toContain('deleteTrack');
  });

  it('NIT: the sync host methods answer synchronously from the real host (never the door)', async () => {
    const { coreSkillHost, CORE_SKILL_SYNC_METHODS } = await import('../core-skill-host');
    const real = { getActiveSceneId: (): string => 'x', getDataDirectory: (): string => '/data/dir', getCliPaths: (): Json => ({ sas: '/bin/sas' }) } as unknown as PluginHost;
    const proxy = coreSkillHost(DRUM, real, IDS.verse, () => undefined);
    expect([...CORE_SKILL_SYNC_METHODS].sort()).toEqual(['getActiveSceneId', 'getCliPaths', 'getDataDirectory']);
    expect(proxy.getActiveSceneId()).toBe(IDS.verse);
    expect((proxy as unknown as { getDataDirectory(): string }).getDataDirectory()).toBe('/data/dir');
    expect((proxy as unknown as { getCliPaths(): Json }).getCliPaths()).toEqual({ sas: '/bin/sas' });
    expect(mockDoor.calls).toEqual([]);
  });
});

describe('a legacy-engine project', () => {
  it('hands the skill the direct host, byte-identical (no door call)', async () => {
    uninstallFakeCore();
    const calls: string[] = [];
    const host: Json = {};
    for (const m of DIRECT_METHODS) host[m] = async (...args: unknown[]): Promise<unknown> => { calls.push(m); return panelAnswer({ content: DRUM_LLM })(m, args); };
    host.getActiveSceneId = (): null => null;
    await activate(host as unknown as PluginHost);
    const r = await run(tool(DRUM, 'generate_drums'), { prompt: 'a beat' });
    expect(r.success).toBe(true);
    expect(calls).toEqual(expect.arrayContaining(['createTrack', 'writeMidiClip', 'setTrackRole']));
    expect(mockDoor.calls).toEqual([]);
  });
});
