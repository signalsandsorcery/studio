import {
  requireProject,
  requireActiveScene,
  findTrackBySelector,
  findSceneBySelector,
  findFxBySelector,
  findSampleBySelector,
  requireSceneHasTracks,
  requireTrackHasPlugin,
} from '../prerequisites';

// Mock the engine + project binding + DB without instantiating the real ones.
jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: jest.fn(),
  },
}));

// Mock the sample library service. The helper imports it lazily so we
// need a real-ish factory that the dynamic import can resolve.
const mockGetAllSamples = jest.fn<unknown[], []>(() => []);
jest.mock('../../../services/sample-library-service', () => ({
  getSampleLibraryService: () => ({
    getAllSamples: mockGetAllSamples,
  }),
}));

import { getSharedEngine } from '../../../../audio-engine/engine-client';
import { projectBindingService } from '../../../../music-engine/services/project-binding-service';

const mockedEngine = getSharedEngine as jest.MockedFunction<typeof getSharedEngine>;
const mockedProject = projectBindingService.getCurrentProject as jest.MockedFunction<
  typeof projectBindingService.getCurrentProject
>;

type FakePluginInfo = {
  index: number;
  name: string;
  pluginId: string;
  enabled: boolean;
  type?: string;
  hasState?: boolean;
};

function makeEngine(overrides: Partial<{
  getTrackList: () => Promise<{ ok: boolean; data?: Array<{ id: string; name: string }>; error?: string }>;
  getSceneList: () => Promise<{ ok: boolean; data?: Array<{ id: string; name: string }>; error?: string }>;
  getSceneInfo: (id: string) => Promise<{ ok: boolean; data?: { trackIds: string[] }; error?: string }>;
  getPluginList: (trackId: string) => Promise<{ ok: boolean; data?: FakePluginInfo[]; error?: string }>;
}> = {}): ReturnType<typeof getSharedEngine> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return {
    getTrackList: overrides.getTrackList ?? (() => Promise.resolve({ ok: true, data: [] })),
    getSceneList: overrides.getSceneList ?? (() => Promise.resolve({ ok: true, data: [] })),
    getSceneInfo: overrides.getSceneInfo ?? (() => Promise.resolve({ ok: true, data: { trackIds: [] } })),
    getPluginList: overrides.getPluginList ?? (() => Promise.resolve({ ok: true, data: [] })),
  } as any;
}

describe('requireProject', () => {
  it('returns ok:true with the project when one is bound', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockedProject.mockReturnValue({ id: 'p1', name: 'My Project', activeSceneId: 's1' } as any);
    const result = requireProject('dsl_track_create');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.project.id).toBe('p1');
  });

  it('returns a suggestion-populated error when no project is bound', () => {
    mockedProject.mockReturnValue(null);
    const result = requireProject('dsl_track_create');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorResult.suggestion).toMatch(/create_project|switch_project/);
      expect(result.errorResult.error).toBe('No project bound');
      expect(result.errorResult.action).toBe('dsl_track_create');
    }
  });
});

describe('requireActiveScene', () => {
  it('returns ok:true with sceneId when an active scene is set', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockedProject.mockReturnValue({ id: 'p1', name: 'P', activeSceneId: 'scene-1' } as any);
    const result = requireActiveScene('dsl_track_create');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.sceneId).toBe('scene-1');
  });

  it('returns error when no project is bound', () => {
    mockedProject.mockReturnValue(null);
    const result = requireActiveScene('dsl_track_create');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errorResult.error).toBe('No project bound');
  });

  it('returns error with scene suggestion when active scene is missing', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockedProject.mockReturnValue({ id: 'p1', name: 'P', activeSceneId: null } as any);
    const result = requireActiveScene('dsl_track_create');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorResult.error).toBe('No active scene');
      // Structured remediation contract — preferred over regex on `suggestion`.
      expect(result.errorResult.remediation?.category).toBe('no_active_scene');
      expect(result.errorResult.remediation?.mcp?.tool).toBe('scene_create');
    }
  });
});

describe('findTrackBySelector', () => {
  it('matches by exact id', async () => {
    mockedEngine.mockResolvedValue(
      makeEngine({
        getTrackList: () =>
          Promise.resolve({ ok: true, data: [{ id: 't-abc', name: 'Bass' }, { id: 't-def', name: 'Drums' }] }),
      })
    );
    const result = await findTrackBySelector('t-abc', 'dsl_set_track_fx');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.trackName).toBe('Bass');
  });

  it('matches by exact name', async () => {
    mockedEngine.mockResolvedValue(
      makeEngine({
        getTrackList: () =>
          Promise.resolve({ ok: true, data: [{ id: 't-abc', name: 'Bass' }] }),
      })
    );
    const result = await findTrackBySelector('Bass', 'dsl_set_track_fx');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.trackId).toBe('t-abc');
  });

  it('falls back to partial name match', async () => {
    mockedEngine.mockResolvedValue(
      makeEngine({
        getTrackList: () =>
          Promise.resolve({ ok: true, data: [{ id: 't-abc', name: 'Sub Bass' }] }),
      })
    );
    const result = await findTrackBySelector('Bass', 'dsl_set_track_fx');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.trackName).toBe('Sub Bass');
  });

  it('returns available tracks in both message and changes when not found', async () => {
    mockedEngine.mockResolvedValue(
      makeEngine({
        getTrackList: () =>
          Promise.resolve({
            ok: true,
            data: [
              { id: 't-1', name: 'Bass' },
              { id: 't-2', name: 'Drums' },
              { id: 't-3', name: 'Keys' },
            ],
          }),
      })
    );
    const result = await findTrackBySelector('Synth Lead', 'dsl_set_track_fx');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorResult.suggestion).toContain('Bass, Drums, Keys');
      expect(result.errorResult.changes?.availableTracks).toEqual([
        { id: 't-1', name: 'Bass' },
        { id: 't-2', name: 'Drums' },
        { id: 't-3', name: 'Keys' },
      ]);
    }
  });

  it('suggests creating a track when none exist', async () => {
    mockedEngine.mockResolvedValue(
      makeEngine({ getTrackList: () => Promise.resolve({ ok: true, data: [] }) })
    );
    const result = await findTrackBySelector('Bass', 'dsl_set_track_fx');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorResult.suggestion).toMatch(/dsl_track_create|compose_scene/);
    }
  });

  it('falls back to engine names + null role when no project is bound (orphan / pre-bind path)', async () => {
    mockedProject.mockReturnValue(null); // no project → no DB join
    mockedEngine.mockResolvedValue(
      makeEngine({
        getTrackList: () =>
          Promise.resolve({ ok: true, data: [{ id: 't-1', name: 'Bass' }] }),
      }),
    );
    // Even without DB enrichment, exact-name match on "Bass" still works.
    const result = await findTrackBySelector('Bass', 'dsl_track_mute');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.trackId).toBe('t-1');
  });

  it('falls back gracefully if the DB query throws (test env / schema drift)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockedProject.mockReturnValue({ id: 'proj-1', name: 'P', activeSceneId: 's1' } as any);
    // Fake DB that throws on prepare — should be caught and the resolver
    // proceeds with engine-only candidates.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockedEngine.mockResolvedValue(
      makeEngine({
        getTrackList: () =>
          Promise.resolve({ ok: true, data: [{ id: 't-1', name: 'Bass' }] }),
      }),
    );
    const result = await findTrackBySelector('Bass', 'dsl_track_mute');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.trackId).toBe('t-1');
  });

});

describe('findSceneBySelector', () => {
  it('matches by name and returns id', async () => {
    mockedEngine.mockResolvedValue(
      makeEngine({
        getSceneList: () =>
          Promise.resolve({ ok: true, data: [{ id: 's-1', name: 'Verse' }, { id: 's-2', name: 'Chorus' }] }),
      })
    );
    const result = await findSceneBySelector('Chorus', 'scene_activate');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.sceneId).toBe('s-2');
  });

  it('lists available scenes when not found', async () => {
    mockedEngine.mockResolvedValue(
      makeEngine({
        getSceneList: () =>
          Promise.resolve({ ok: true, data: [{ id: 's-1', name: 'Verse' }] }),
      })
    );
    const result = await findSceneBySelector('Bridge', 'scene_activate');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorResult.suggestion).toContain('Verse');
      expect(result.errorResult.changes?.availableScenes).toEqual([{ id: 's-1', name: 'Verse' }]);
    }
  });

});

describe('requireSceneHasTracks', () => {
  it('returns ok with trackIds when scene has content', async () => {
    mockedEngine.mockResolvedValue(
      makeEngine({
        getSceneInfo: () => Promise.resolve({ ok: true, data: { trackIds: ['t-1', 't-2'] } }),
      })
    );
    const result = await requireSceneHasTracks('s-1', 'dsl_play');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.trackIds).toEqual(['t-1', 't-2']);
  });

  it('suggests creating tracks when scene is empty', async () => {
    mockedEngine.mockResolvedValue(
      makeEngine({
        getSceneInfo: () => Promise.resolve({ ok: true, data: { trackIds: [] } }),
      })
    );
    const result = await requireSceneHasTracks('s-1', 'dsl_play');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorResult.suggestion).toMatch(/dsl_track_create|compose_scene/);
    }
  });
});

// ---------------------------------------------------------------------------
// Universal Domain Handle — Phase 1
// ---------------------------------------------------------------------------

describe('findFxBySelector', () => {
  it('resolves "reverb" on a track when one matching plugin exists', async () => {
    mockedProject.mockReturnValue(null); // skip DB enrichment — engine names already friendly
    mockedEngine.mockResolvedValue(
      makeEngine({
        getTrackList: () =>
          Promise.resolve({ ok: true, data: [{ id: 't-bass', name: 'Bass' }] }),
        getPluginList: () =>
          Promise.resolve({
            ok: true,
            data: [
              { index: 0, name: 'TAL-Compressor', pluginId: 'fx-comp', enabled: true },
              { index: 1, name: 'TAL-Reverb-4', pluginId: 'fx-rev', enabled: true },
            ],
          }),
      }),
    );
    const result = await findFxBySelector('Bass', 'reverb', 'dsl_fx_remove');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.trackId).toBe('t-bass');
      expect(result.fxId).toBe('fx-rev');
      expect(result.fxFamily).toBe('reverb');
      expect(result.fxIndex).toBe(1);
    }
  });

  it('propagates a track clarification when the track selector is ambiguous', async () => {
    mockedProject.mockReturnValue(null);
    mockedEngine.mockResolvedValue(
      makeEngine({
        getTrackList: () =>
          Promise.resolve({
            ok: true,
            data: [
              { id: 't-1', name: 'Synth Lead' },
              { id: 't-2', name: 'Synth Pad' },
            ],
          }),
        // getPluginList should NOT be hit when the track leg is ambiguous.
        getPluginList: () => {
          throw new Error('should not enumerate plugins when track is ambiguous');
        },
      }),
    );
    const result = await findFxBySelector('synth', 'reverb', 'dsl_fx_remove');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorResult.clarification).toBeDefined();
      // clarification is for the TRACK, not the FX.
      expect(result.errorResult.clarification?.question).toMatch(/Which track/);
    }
  });

  it('returns ambiguous clarification when 2+ plugins of the family exist', async () => {
    mockedProject.mockReturnValue(null);
    mockedEngine.mockResolvedValue(
      makeEngine({
        getTrackList: () =>
          Promise.resolve({ ok: true, data: [{ id: 't-bass', name: 'Bass' }] }),
        getPluginList: () =>
          Promise.resolve({
            ok: true,
            data: [
              { index: 0, name: 'TAL-Reverb-4', pluginId: 'fx-rev-1', enabled: true },
              { index: 1, name: 'ValhallaRoom (reverb)', pluginId: 'fx-rev-2', enabled: true },
            ],
          }),
      }),
    );
    const result = await findFxBySelector('Bass', 'reverb', 'dsl_fx_remove');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorResult.clarification).toBeDefined();
      expect(result.errorResult.clarification?.question).toMatch(/Which FX/);
      expect(result.errorResult.clarification?.options.length).toBe(2);
      const avail = result.errorResult.changes?.availableFx as
        | ReadonlyArray<{ id: string; family: string | null }>
        | undefined;
      expect(avail?.map((p) => p.id).sort()).toEqual(['fx-rev-1', 'fx-rev-2']);
    }
  });

  it('"second reverb" disambiguates two reverbs by position', async () => {
    mockedProject.mockReturnValue(null);
    mockedEngine.mockResolvedValue(
      makeEngine({
        getTrackList: () =>
          Promise.resolve({ ok: true, data: [{ id: 't-bass', name: 'Bass' }] }),
        getPluginList: () =>
          Promise.resolve({
            ok: true,
            data: [
              { index: 0, name: 'TAL-Reverb-4', pluginId: 'fx-rev-1', enabled: true },
              { index: 1, name: 'ValhallaRoom (reverb)', pluginId: 'fx-rev-2', enabled: true },
            ],
          }),
      }),
    );
    const result = await findFxBySelector('Bass', 'second reverb', 'dsl_fx_remove');
    expect(result.ok).toBe(true);
    if (result.ok) {
      // 1st in family-order is fx-rev-1 (index 0); 2nd is fx-rev-2.
      expect(result.fxId).toBe('fx-rev-2');
      expect(result.fxIndex).toBe(1);
    }
  });

  it('returns not_found with availableFx when the family is absent', async () => {
    mockedProject.mockReturnValue(null);
    mockedEngine.mockResolvedValue(
      makeEngine({
        getTrackList: () =>
          Promise.resolve({ ok: true, data: [{ id: 't-bass', name: 'Bass' }] }),
        getPluginList: () =>
          Promise.resolve({
            ok: true,
            data: [
              { index: 0, name: 'TAL-Compressor', pluginId: 'fx-comp', enabled: true },
            ],
          }),
      }),
    );
    const result = await findFxBySelector('Bass', 'reverb', 'dsl_fx_remove');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorResult.error).toBe('Plugin not found');
      expect(result.errorResult.remediation?.reason).toMatch(/not found/);
      const avail = result.errorResult.changes?.availableFx as
        | ReadonlyArray<{ name: string }>
        | undefined;
      expect(avail?.map((p) => p.name)).toEqual(['TAL-Compressor']);
    }
  });

  it('suggests loading FX when the rack is empty', async () => {
    mockedProject.mockReturnValue(null);
    mockedEngine.mockResolvedValue(
      makeEngine({
        getTrackList: () =>
          Promise.resolve({ ok: true, data: [{ id: 't-bass', name: 'Bass' }] }),
        getPluginList: () => Promise.resolve({ ok: true, data: [] }),
      }),
    );
    const result = await findFxBySelector('Bass', 'reverb', 'dsl_fx_remove');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorResult.suggestion).toMatch(/dsl_load_fx_chain/);
    }
  });

  it('engine RPC failure → engine_unreachable remediation', async () => {
    mockedProject.mockReturnValue(null);
    mockedEngine.mockResolvedValue(
      makeEngine({
        getTrackList: () =>
          Promise.resolve({ ok: true, data: [{ id: 't-bass', name: 'Bass' }] }),
        getPluginList: () => Promise.resolve({ ok: false, error: 'engine down' }),
      }),
    );
    const result = await findFxBySelector('Bass', 'reverb', 'dsl_fx_remove');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorResult.remediation?.category).toBe('engine_unreachable');
    }
  });
});

describe('findSampleBySelector', () => {
  beforeEach(() => {
    mockGetAllSamples.mockReset();
    mockGetAllSamples.mockReturnValue([]);
  });

  it('resolves "disco kick" via category + tag intersection', async () => {
    mockGetAllSamples.mockReturnValue([
      {
        id: 's-disco',
        filename: '70s-kick.wav',
        category: 'drums',
        bpm: 120,
        keyTonic: null,
        keyMode: null,
        tags: ['disco', 'analog'],
      },
      {
        id: 's-lofi',
        filename: 'lofi-kick.wav',
        category: 'drums',
        bpm: 90,
        keyTonic: null,
        keyMode: null,
        tags: ['lofi', 'dusty'],
      },
    ]);
    const result = await findSampleBySelector('disco kick', 'dsl_sample_add');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.sampleId).toBe('s-disco');
      expect(result.sampleFilename).toBe('70s-kick.wav');
    }
  });

  it('returns clarification when 2+ samples score evenly on category alone', async () => {
    mockGetAllSamples.mockReturnValue([
      { id: 's1', filename: 'k1.wav', category: 'drums', bpm: null, keyTonic: null, keyMode: null, tags: null },
      { id: 's2', filename: 'k2.wav', category: 'drums', bpm: null, keyTonic: null, keyMode: null, tags: null },
    ]);
    const result = await findSampleBySelector('kick', 'dsl_sample_add');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorResult.clarification).toBeDefined();
      expect(result.errorResult.clarification?.options.length).toBe(2);
      const avail = result.errorResult.changes?.availableSamples as
        | ReadonlyArray<{ id: string; category: string | null }>
        | undefined;
      expect(avail?.map((s) => s.id).sort()).toEqual(['s1', 's2']);
    }
  });

  it('targetBpm hint biases scoring toward matching BPM', async () => {
    mockGetAllSamples.mockReturnValue([
      { id: 's-120', filename: 'k1.wav', category: 'drums', bpm: 120, keyTonic: null, keyMode: null, tags: null },
      { id: 's-90', filename: 'k2.wav', category: 'drums', bpm: 90, keyTonic: null, keyMode: null, tags: null },
    ]);
    const result = await findSampleBySelector('kick', 'dsl_sample_add', { targetBpm: 120 });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.sampleId).toBe('s-120');
  });

  it('returns sample_not_found when nothing matches but library is non-empty', async () => {
    mockGetAllSamples.mockReturnValue([
      { id: 's1', filename: 'guitar.wav', category: 'guitar', bpm: null, keyTonic: null, keyMode: null, tags: null },
    ]);
    const result = await findSampleBySelector('flute', 'dsl_sample_add');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorResult.error).toBe('Sample not found');
      expect(result.errorResult.remediation?.category).toBe('sample_not_found');
    }
  });

  it('returns sample_lib_not_indexed remediation when the library is empty', async () => {
    mockGetAllSamples.mockReturnValue([]);
    const result = await findSampleBySelector('kick', 'dsl_sample_add');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorResult.remediation?.category).toBe('sample_lib_not_indexed');
    }
  });
});

describe('requireTrackHasPlugin', () => {
  // Regression (2026-08-31): this gate read getTrackInfo().data.plugins, but
  // the engine's track.info response has never carried a plugins field — the
  // gate refused every call and dead-blocked the fx_* rack tools. It must
  // read plugin.list, the same source fx_list_plugins renders.
  it('passes when plugin.list reports a populated rack', async () => {
    mockedEngine.mockResolvedValue(
      makeEngine({
        getPluginList: () =>
          Promise.resolve({
            ok: true,
            data: [
              { index: 0, name: 'Vital', pluginId: '3651', enabled: true },
              { index: 1, name: 'Level Meter', pluginId: '3008', enabled: true },
            ],
          }),
      }),
    );
    const result = await requireTrackHasPlugin('3006', 'fx_remove_plugin');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.pluginCount).toBe(2);
    }
  });

  it('matches an explicit pluginId against itemID, identifier, or name', async () => {
    mockedEngine.mockResolvedValue(
      makeEngine({
        getPluginList: () =>
          Promise.resolve({
            ok: true,
            data: [
              {
                index: 0,
                name: 'Vital',
                pluginId: '3651',
                identifier: 'VST3-Vital-9d2e5acd-6e1cebf4',
                enabled: true,
              },
            ],
          }),
      }),
    );
    expect(
      (await requireTrackHasPlugin('3006', 'fx_set_param', 'VST3-Vital-9d2e5acd-6e1cebf4')).ok,
    ).toBe(true);
    expect((await requireTrackHasPlugin('3006', 'fx_set_param', 'Vital')).ok).toBe(true);
    expect((await requireTrackHasPlugin('3006', 'fx_set_param', 'Diva')).ok).toBe(false);
  });

  it('refuses when the rack is empty or unreadable', async () => {
    mockedEngine.mockResolvedValue(
      makeEngine({ getPluginList: () => Promise.resolve({ ok: true, data: [] }) }),
    );
    const empty = await requireTrackHasPlugin('3006', 'fx_remove_plugin');
    expect(empty.ok).toBe(false);

    mockedEngine.mockResolvedValue(
      makeEngine({ getPluginList: () => Promise.resolve({ ok: false, error: 'engine gone' }) }),
    );
    const down = await requireTrackHasPlugin('3006', 'fx_remove_plugin');
    expect(down.ok).toBe(false);
  });
});
