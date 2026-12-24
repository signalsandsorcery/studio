/**
 * Tests for the drum + instrument plugin-skill handlers (generate + shuffle).
 *
 * These are the agent equivalents of the panels' Generate / 🎲 buttons.
 * Generate handlers only touch the injected PluginHost, so they're driven with
 * a mock host. Shuffle handlers additionally resolve a track via
 * findTrackBySelector (audio-engine-backed) and read the persisted role from
 * the DB — those collaborators are mocked the same way preset-tools.test.ts
 * (the dsl_shuffle_preset analog) mocks them.
 */

const mockEngine = {
  getTrackList: jest.fn(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockResolvedValue(mockEngine),
}));

const mockProjectBindingService = {
  getCurrentProject: jest.fn(),
};

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));

const mockDb = {
  prepare: jest.fn(),
};

import { getSkillRegistration } from '../plugin-skill-handlers';
import { PluginError, type PluginHost } from '../../../shared/types/plugin-sdk.types';
import type { OperationResult } from '../../../shared/types/tool-registry.types';

const DRUM = '@signalsandsorcery/drum-generator';
const INSTRUMENT = '@signalsandsorcery/instrument-generator';

type HostSpies = {
  createTrack: jest.Mock;
  deleteTrack: jest.Mock;
  getMusicalContext: jest.Mock;
  getPluginTracks: jest.Mock;
  getGenerationContext: jest.Mock;
  generateWithLLM: jest.Mock;
  postProcessMidi: jest.Mock;
  writeMidiClip: jest.Mock;
  setTrackRole: jest.Mock;
  setTrackDrumKit: jest.Mock;
  setTrackInstrumentSampler: jest.Mock;
  getSamplePackRoot: jest.Mock;
  listAudioFiles: jest.Mock;
  readTextFile: jest.Mock;
};

function makeHost(opts: {
  packRoot?: string | null;
  audioFiles?: string[];
  llmContent?: string;
  textFile?: string | null;
} = {}): { host: PluginHost; spies: HostSpies } {
  const spies: HostSpies = {
    createTrack: jest.fn().mockResolvedValue({ id: 'eng-new', name: 'track', dbId: 'db-new' }),
    deleteTrack: jest.fn().mockResolvedValue(undefined),
    getMusicalContext: jest.fn().mockResolvedValue({
      key: 'C',
      mode: 'minor',
      bpm: 120,
      bars: 4,
      genre: null,
      timeSignature: '4/4',
      chordProgression: [],
      contractPrompt: null,
    }),
    // Sibling-awareness read the generate handlers now make (empty context ⇒
    // formatConcurrentTracks returns '' ⇒ prompts unchanged for these tests).
    // getPluginTracks feeds the drum handler's sibling PINNING — empty here,
    // so no pins and the single-arg getGenerationContext call is preserved.
    getPluginTracks: jest.fn().mockResolvedValue([]),
    getGenerationContext: jest.fn().mockResolvedValue({
      chordProgression: { key: { tonic: 'C', mode: 'minor' }, chordsWithTiming: [], genre: null },
      concurrentTracks: [],
    }),
    generateWithLLM: jest
      .fn()
      .mockResolvedValue({ content: opts.llmContent ?? '{}', tokensUsed: 10, model: 'test' }),
    postProcessMidi: jest.fn(async (notes: unknown) => notes),
    writeMidiClip: jest.fn().mockResolvedValue({}),
    setTrackRole: jest.fn().mockResolvedValue(undefined),
    setTrackDrumKit: jest.fn().mockResolvedValue(undefined),
    setTrackInstrumentSampler: jest.fn().mockResolvedValue(undefined),
    getSamplePackRoot: jest
      .fn()
      .mockResolvedValue(opts.packRoot === undefined ? '/fake/root' : opts.packRoot),
    listAudioFiles: jest.fn().mockResolvedValue(opts.audioFiles ?? []),
    readTextFile: jest.fn().mockResolvedValue(opts.textFile ?? null),
  };
  return { host: spies as unknown as PluginHost, spies };
}

function run(
  pluginId: string,
  skillId: string,
  params: Record<string, unknown>,
  host: PluginHost,
): Promise<OperationResult> {
  const reg = getSkillRegistration(pluginId, skillId);
  if (!reg) throw new Error(`no registration for ${pluginId}:${skillId}`);
  return reg.handler(params, host);
}

/** Configure the mocked DB: enrichment rows (.all) + role read (.get). */
function dbSetup(opts: { role?: string | null; enrichRows?: unknown[] }): void {
  mockDb.prepare.mockReturnValue({
    all: jest.fn().mockReturnValue(opts.enrichRows ?? []),
    get: jest.fn().mockReturnValue(opts.role !== undefined ? { role: opts.role } : undefined),
  });
}

const DRUM_LLM = JSON.stringify({
  notes: [{ pitch: 38, startBeat: 0, durationBeats: 0.25, velocity: 110 }],
  role: 'kick',
});
const INSTRUMENT_LLM = JSON.stringify({
  notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 96 }],
  category: 'plucks',
});

describe('plugin-skill-handlers: visibility wiring', () => {
  it('surfaces generation skills (deferLoading:false) and defers shuffle skills', () => {
    expect(getSkillRegistration(DRUM, 'generate_drums')?.deferLoading).toBe(false);
    expect(getSkillRegistration(DRUM, 'shuffle_drum_sample')?.deferLoading).toBeUndefined();
    expect(getSkillRegistration(INSTRUMENT, 'generate_instrument')?.deferLoading).toBe(false);
    expect(getSkillRegistration(INSTRUMENT, 'shuffle_instrument')?.deferLoading).toBeUndefined();
  });
});

describe('drum-generator: generate_drums', () => {
  it('generates a pattern, sets the role, loads a sample, and offers next steps', async () => {
    const { host, spies } = makeHost({
      audioFiles: ['/fake/root/kick/k1.wav', '/fake/root/snare/s1.wav'],
      llmContent: DRUM_LLM,
    });
    const result = await run(DRUM, 'generate_drums', { prompt: 'four on the floor' }, host);

    expect(result.success).toBe(true);
    expect(result.changes?.role).toBe('kick');
    expect(result.changes?.trackId).toBe('eng-new');
    expect(result.changes?.noteCount).toBe(1);
    expect(spies.setTrackRole).toHaveBeenCalledWith('eng-new', 'kick');
    expect(spies.setTrackDrumKit).toHaveBeenCalledWith(
      'eng-new',
      expect.objectContaining({ samplePath: expect.stringContaining('/kick/') }),
    );
    // notes are flattened to pitch 60 (drum sampler neutral key)
    expect(spies.postProcessMidi).toHaveBeenCalledWith(
      [expect.objectContaining({ pitch: 60 })],
      { quantize: false, removeOverlaps: true },
    );
    expect(result.nextSteps?.[0].mcp?.tool).toBe(`plugin:${DRUM}:shuffle_drum_sample`);
  });

  it('rejects an empty prompt before creating a track', async () => {
    const { host, spies } = makeHost({ audioFiles: ['/fake/root/kick/k1.wav'] });
    const result = await run(DRUM, 'generate_drums', { prompt: '   ' }, host);

    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('validation_failed');
    expect(spies.createTrack).not.toHaveBeenCalled();
  });

  it('returns sample_lib_not_indexed when no drum samples are installed', async () => {
    const { host, spies } = makeHost({ audioFiles: [], llmContent: DRUM_LLM });
    const result = await run(DRUM, 'generate_drums', { prompt: 'a beat' }, host);

    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('sample_lib_not_indexed');
    expect(spies.createTrack).not.toHaveBeenCalled();
  });

  it('rolls back the created track when the LLM returns no notes', async () => {
    const { host, spies } = makeHost({
      audioFiles: ['/fake/root/kick/k1.wav'],
      llmContent: '{"notes":[]}',
    });
    const result = await run(DRUM, 'generate_drums', { prompt: 'a beat' }, host);

    expect(result.success).toBe(false);
    expect(spies.createTrack).toHaveBeenCalled();
    expect(spies.deleteTrack).toHaveBeenCalledWith('eng-new');
  });

  it.each([
    ['nobody is signed in', new PluginError('NOT_AUTHENTICATED', 'Please log in to use AI features.'), 'Drum generation requires sign-in'],
    ['something else failed', new PluginError('LLM_UNAVAILABLE', 'LLM generation failed: 401 bars are too many'), 'Failed to generate drum pattern'],
  ])('%s: the agent is told so', async (_why, error, message) => {
    const { host } = makeHost({ audioFiles: ['/fake/root/kick/k1.wav'], llmContent: DRUM_LLM });
    host.generateWithLLM = async () => { throw error; };
    expect(await run(DRUM, 'generate_drums', { prompt: 'a beat' }, host)).toMatchObject({ success: false, message });
  });
});

describe('instrument-generator: generate_instrument', () => {
  it('generates a pitched part, sets the category, and loads a sampler', async () => {
    const { host, spies } = makeHost({
      audioFiles: ['/fake/root/plucks/p1.wav', '/fake/root/plucks/p2.wav'],
      llmContent: INSTRUMENT_LLM,
    });
    const result = await run(INSTRUMENT, 'generate_instrument', { prompt: 'a pluck arp' }, host);

    expect(result.success).toBe(true);
    expect(result.changes?.category).toBe('plucks');
    expect(spies.setTrackRole).toHaveBeenCalledWith('eng-new', 'plucks');
    expect(spies.setTrackInstrumentSampler).toHaveBeenCalledWith(
      'eng-new',
      expect.objectContaining({ zones: expect.any(Array) }),
    );
    // pitched: no flatten, overlaps preserved
    expect(spies.postProcessMidi).toHaveBeenCalledWith(expect.any(Array), {
      quantize: false,
      removeOverlaps: false,
    });
    expect(result.nextSteps?.[0].mcp?.tool).toBe(`plugin:${INSTRUMENT}:shuffle_instrument`);
  });

  it('returns sample_lib_not_indexed when the pack is not installed', async () => {
    const { host, spies } = makeHost({ packRoot: null, llmContent: INSTRUMENT_LLM });
    const result = await run(INSTRUMENT, 'generate_instrument', { prompt: 'a pad' }, host);

    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('sample_lib_not_indexed');
    expect(spies.createTrack).not.toHaveBeenCalled();
  });

  it('rolls back the created track when the LLM returns no notes', async () => {
    const { host, spies } = makeHost({
      audioFiles: ['/fake/root/plucks/p1.wav'],
      llmContent: '{"notes":[]}',
    });
    const result = await run(INSTRUMENT, 'generate_instrument', { prompt: 'a pad' }, host);

    expect(result.success).toBe(false);
    expect(spies.createTrack).toHaveBeenCalled();
    expect(spies.deleteTrack).toHaveBeenCalledWith('eng-new');
  });
});

describe('the musician\'s own imported sounds', () => {
  /** Files by root, as the panels see them: the stock library, and one folder imported by hand. */
  const own = (stock: string | null, files: Record<string, string[]>, llmContent: string) => {
    const made = makeHost({ packRoot: stock, llmContent });
    made.spies.listAudioFiles.mockImplementation(async (root: string) => files[root] ?? []);
    return { ...made, host: { ...made.spies, getUserSampleRoots: async (kind: string) => [`/own/${kind}`] } as unknown as PluginHost };
  };

  it('are enough without the stock library', async () => {
    const drums = own(null, { '/own/drums': ['/own/drums/kick/mine.wav'] }, DRUM_LLM);
    expect(await run(DRUM, 'generate_drums', { prompt: 'four on the floor' }, drums.host)).toMatchObject({ success: true, changes: { role: 'kick' } });
    expect(drums.spies.setTrackDrumKit).toHaveBeenCalledWith('eng-new', { samplePath: '/own/drums/kick/mine.wav' });
    const keys = own(null, { '/own/instruments': ['/own/instruments/plucks/mine.wav'] }, INSTRUMENT_LLM);
    expect(await run(INSTRUMENT, 'generate_instrument', { prompt: 'a pluck' }, keys.host)).toMatchObject({ success: true, changes: { category: 'plucks' } });
    expect(JSON.stringify(keys.spies.setTrackInstrumentSampler.mock.calls)).toContain('/own/instruments/plucks/mine.wav');
  });

  it('stand beside the stock library', async () => {
    const drums = own('/stock', { '/stock': ['/stock/snare/s.wav'], '/own/drums': ['/own/drums/kick/mine.wav'] }, DRUM_LLM);
    await run(DRUM, 'generate_drums', { prompt: 'four on the floor' }, drums.host);
    expect(drums.spies.setTrackDrumKit).toHaveBeenCalledWith('eng-new', { samplePath: '/own/drums/kick/mine.wav' });
    const keys = own('/stock', { '/stock': ['/stock/pads/s.wav'], '/own/instruments': ['/own/instruments/plucks/mine.wav'] }, INSTRUMENT_LLM);
    expect(await run(INSTRUMENT, 'generate_instrument', { prompt: 'a pluck' }, keys.host)).toMatchObject({ changes: { category: 'plucks' } });
  });
});

describe('drum-generator: shuffle_drum_sample', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockProjectBindingService.getCurrentProject.mockReturnValue({ id: 'proj-1' });
    mockEngine.getTrackList.mockResolvedValue({
      ok: true,
      data: [{ id: 'eng-1', name: 'Kick' }],
    });
  });

  it('rejects an empty selector with validation_failed', async () => {
    const { host } = makeHost();
    const result = await run(DRUM, 'shuffle_drum_sample', { track: '' }, host);

    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('validation_failed');
  });

  it('returns unsupported_value when the track has no role', async () => {
    dbSetup({
      role: null,
      enrichRows: [{ engine_track_id: 'eng-1', role: null, display_name: 'Kick' }],
    });
    const { host, spies } = makeHost({ audioFiles: ['/fake/root/kick/k1.wav'] });
    const result = await run(DRUM, 'shuffle_drum_sample', { track: 'Kick' }, host);

    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('unsupported_value');
    expect(spies.setTrackDrumKit).not.toHaveBeenCalled();
  });
});

describe('instrument-generator: shuffle_instrument', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockProjectBindingService.getCurrentProject.mockReturnValue({ id: 'proj-1' });
    mockEngine.getTrackList.mockResolvedValue({
      ok: true,
      data: [{ id: 'eng-2', name: 'Keys' }],
    });
  });

  it('returns unsupported_value when the track has no category', async () => {
    dbSetup({
      role: null,
      enrichRows: [{ engine_track_id: 'eng-2', role: null, display_name: 'Keys' }],
    });
    const { host, spies } = makeHost({ audioFiles: ['/fake/root/plucks/p1.wav'] });
    const result = await run(INSTRUMENT, 'shuffle_instrument', { track: 'Keys' }, host);

    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('unsupported_value');
    expect(spies.setTrackInstrumentSampler).not.toHaveBeenCalled();
  });
});
