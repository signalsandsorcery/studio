/**
 * drum_fills plugin skill — the agent twin of the drum panel's Fills zone.
 *
 * Driven with a mock PluginHost (the plugin-skill-handlers.test.ts idiom):
 * the handler orchestrates ONLY host methods, and the heavy lifting lives in
 * the drum plugin package's shared materialize-fills modules (also exercised
 * by the plugin repo's own jest suite). Load-bearing cases: generation
 * materializes borrowed-sound tracks + unit grouping, the groove-less and
 * scene-less guards, list/remove/regenerate flows, and the take-it-or-
 * leave-it invariants (tail clamp, pitch 60, meta persistence).
 */

// Module-level collaborators of plugin-skill-handlers (drum shuffle path)
// must be mocked BEFORE import — the real project-binding-service/database
// modules open handles that keep jest alive (same setup as
// plugin-skill-handlers.test.ts).
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockResolvedValue({ getTrackList: jest.fn() }),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn().mockReturnValue(null) },
}));

import { getSkillRegistration } from '../plugin-skill-handlers';
import type { PluginHost } from '../../../shared/types/plugin-sdk.types';
import type { OperationResult } from '../../../shared/types/tool-registry.types';

const DRUM = '@signalsandsorcery/drum-generator';
const SCENE = 'scene-1';

interface CreatedTrack {
  id: string;
  dbId: string;
  name: string;
  role?: string;
}

function makeFillHost(opts: {
  grooveHandles?: Array<{ id: string; dbId: string; name: string; role: string }>;
  sceneData?: Record<string, unknown>;
  llmResponses?: string[];
  activeScene?: string | null;
}) {
  const sceneData: Record<string, unknown> = { ...(opts.sceneData ?? {}) };
  const created: CreatedTrack[] = [];
  const deleted: string[] = [];
  let llmCall = 0;
  let trackSeq = 0;

  const spies = {
    getActiveSceneId: jest.fn(() => (opts.activeScene === undefined ? SCENE : opts.activeScene)),
    getAllSceneData: jest.fn(async () => ({ ...sceneData })),
    getPluginTracks: jest.fn(async () => [
      ...(opts.grooveHandles ?? []),
      ...created.filter((t) => !deleted.includes(t.id)),
    ]),
    getMusicalContext: jest.fn(async () => ({
      key: 'C',
      mode: 'minor',
      bpm: 120,
      bars: 4,
      genre: null,
      timeSignature: '4/4',
      chordProgression: [],
      contractPrompt: null,
    })),
    getGenerationContext: jest.fn(async () => ({
      chordProgression: { key: { tonic: 'C', mode: 'minor' }, chordsWithTiming: [], genre: null },
      concurrentTracks: [],
    })),
    generateWithLLM: jest.fn(async () => {
      const responses = opts.llmResponses ?? [];
      const content = responses[Math.min(llmCall, responses.length - 1)] ?? '{}';
      llmCall += 1;
      return { content, tokensUsed: 10, model: 'test' };
    }),
    postProcessMidi: jest.fn(async (notes: unknown) => notes),
    createTrack: jest.fn(async ({ name }: { name: string }) => {
      trackSeq += 1;
      const t = { id: `eng-fill-${trackSeq}`, dbId: `db-fill-${trackSeq}`, name };
      created.push(t);
      return t;
    }),
    deleteTrack: jest.fn(async (id: string) => {
      deleted.push(id);
    }),
    writeMidiClip: jest.fn(async () => ({})),
    setTrackRole: jest.fn(async () => undefined),
    setTrackDrumKit: jest.fn(async () => undefined),
    setTrackVolume: jest.fn(async () => undefined),
    setTrackPan: jest.fn(async () => undefined),
    getTrackInfo: jest.fn(async () => ({
      muted: false,
      soloed: false,
      volume: 0.6,
      pan: -0.2,
      hasMidi: true,
    })),
    copyTrackFxFrom: jest.fn(async () => ({ copied: [], failed: [] })),
    getTrackSound: jest.fn(async () => null),
    setSceneData: jest.fn(async (_scene: string, key: string, value: unknown) => {
      sceneData[key] = value;
    }),
    deleteSceneData: jest.fn(async (_scene: string, key: string) => {
      delete sceneData[key];
    }),
    groupTrackAlternatives: jest.fn(async () => undefined),
    removeTrackAlternative: jest.fn(async () => undefined),
  };
  return { host: spies as unknown as PluginHost, spies, sceneData, created };
}

function run(params: Record<string, unknown>, host: PluginHost): Promise<OperationResult> {
  const reg = getSkillRegistration(DRUM, 'drum_fills');
  if (!reg) throw new Error('drum_fills is not registered');
  return reg.handler(params, host);
}

const GROOVE = [
  { id: 'eng-kick', dbId: 'db-kick', name: 'Kick', role: 'kick' },
  { id: 'eng-snare', dbId: 'db-snare', name: 'Snare', role: 'snare' },
];

const GROOVE_SCENE_DATA = {
  'track:db-kick:samplePath': '/pack/kick/one.wav',
  'track:db-snare:samplePath': '/pack/snare/two.wav',
};

const SNARE_FILL_LLM = JSON.stringify({
  name: 'Snare rush',
  lengthBars: 1,
  parts: [
    {
      role: 'snare',
      notes: [
        { pitch: 38, startBeat: 15, durationBeats: 0.2, velocity: 100 },
        { pitch: 38, startBeat: 15.5, durationBeats: 0.2, velocity: 115 },
        { pitch: 38, startBeat: 2, durationBeats: 0.2, velocity: 90 }, // outside the tail → clamped away
      ],
    },
  ],
});

const KICK_TOM_FILL_LLM = JSON.stringify({
  name: 'Kick build',
  lengthBars: 2,
  parts: [
    { role: 'kick', notes: [{ pitch: 36, startBeat: 12, durationBeats: 0.2, velocity: 100 }] },
    // 'tom-low' is not a groove role here → dropped by the parser; only kick survives.
    { role: 'snare', notes: [{ pitch: 38, startBeat: 14, durationBeats: 0.2, velocity: 105 }] },
  ],
});

describe('drum_fills: registration', () => {
  it('is registered and deferred (progressive disclosure)', () => {
    const reg = getSkillRegistration(DRUM, 'drum_fills');
    expect(reg).toBeDefined();
    expect(reg?.deferLoading).toBeUndefined(); // default true — not on the default surface
  });
});

describe('drum_fills: guards', () => {
  it('fails without an active scene', async () => {
    const { host } = makeFillHost({ activeScene: null });
    const result = await run({ action: 'generate' }, host);
    expect(result.success).toBe(false);
    expect(result.message).toContain('scene');
  });

  it('fails to generate without a groove to borrow sounds from', async () => {
    const { host } = makeFillHost({ grooveHandles: [] });
    const result = await run({ action: 'generate' }, host);
    expect(result.success).toBe(false);
    expect(result.remediation?.reason).toContain('groove');
  });
});

describe('drum_fills: generate', () => {
  it('materializes a fill borrowing the source sound, tail-clamped at pitch 60', async () => {
    const { host, spies, sceneData } = makeFillHost({
      grooveHandles: GROOVE,
      sceneData: GROOVE_SCENE_DATA,
      llmResponses: [SNARE_FILL_LLM],
    });
    const result = await run({ action: 'generate', count: 1 }, host);
    expect(result.success).toBe(true);

    // One part → one created track, real role, borrowed sample.
    expect(spies.createTrack).toHaveBeenCalledTimes(1);
    expect(spies.setTrackRole).toHaveBeenCalledWith('eng-fill-1', 'snare');
    expect(spies.setTrackDrumKit).toHaveBeenCalledWith('eng-fill-1', {
      samplePath: '/pack/snare/two.wav',
    });
    // Mix copied from the source at creation.
    expect(spies.setTrackVolume).toHaveBeenCalledWith('eng-fill-1', 0.6);
    expect(spies.setTrackPan).toHaveBeenCalledWith('eng-fill-1', -0.2);
    expect(spies.copyTrackFxFrom).toHaveBeenCalledWith('eng-fill-1', 'db-snare');

    // Tail clamp (4 bars of 4/4, 1-bar fill → [12,16)): the beat-2 note is
    // gone and every survivor is flattened to the sampler's pitch 60.
    const clip = (spies.writeMidiClip.mock.calls[0] as unknown[])[1] as {
      notes: Array<{ pitch: number; startBeat: number }>;
    };
    expect(clip.notes.map((n) => n.startBeat)).toEqual([15, 15.5]);
    expect(clip.notes.every((n) => n.pitch === 60)).toBe(true);

    // Fill meta persisted under the member's dbId.
    const meta = sceneData['track:db-fill-1:fill'] as {
      fillName: string;
      role: string;
      sourceTrackDbId: string;
      unitOrder: number;
    };
    expect(meta.fillName).toBe('Snare rush');
    expect(meta.role).toBe('snare');
    expect(meta.sourceTrackDbId).toBe('db-snare');
    expect(meta.unitOrder).toBe(0);

    // A lone fill stays ungrouped (it just plays every loop).
    expect(spies.groupTrackAlternatives).not.toHaveBeenCalled();
  });

  it('groups fills as UNITS once there are two', async () => {
    const { host, spies } = makeFillHost({
      grooveHandles: GROOVE,
      sceneData: GROOVE_SCENE_DATA,
      llmResponses: [SNARE_FILL_LLM, KICK_TOM_FILL_LLM],
    });
    const result = await run({ action: 'generate', count: 2 }, host);
    expect(result.success).toBe(true);
    expect((result.changes as { generated: number }).generated).toBe(2);

    // Fill 2 kept two parts (kick + snare) → 3 tracks total, grouped as
    // [ [fill1-snare], [fill2-kick, fill2-snare] ].
    expect(spies.groupTrackAlternatives).toHaveBeenCalledTimes(1);
    const units = (spies.groupTrackAlternatives.mock.calls[0] as unknown[])[0] as string[][];
    expect(units).toHaveLength(2);
    expect(units[0]).toEqual(['eng-fill-1']);
    expect(units[1].sort()).toEqual(['eng-fill-2', 'eng-fill-3']);
  });

  it('keeps earlier fills when a later generation fails (partial success)', async () => {
    const { host, spies } = makeFillHost({
      grooveHandles: GROOVE,
      sceneData: GROOVE_SCENE_DATA,
      llmResponses: [SNARE_FILL_LLM, 'not json at all'],
    });
    const result = await run({ action: 'generate', count: 2 }, host);
    expect(result.success).toBe(true);
    const changes = result.changes as { generated: number; failures: string[] };
    expect(changes.generated).toBe(1);
    expect(changes.failures).toHaveLength(1);
    expect(spies.createTrack).toHaveBeenCalledTimes(1);
  });
});

describe('drum_fills: list / remove / regenerate', () => {
  const EXISTING_FILL_DATA = {
    ...GROOVE_SCENE_DATA,
    'track:db-fill-a:fill': {
      version: 1,
      fillId: 'fill-a',
      fillName: 'Snare rush',
      fillPrompt: null,
      unitOrder: 0,
      role: 'snare',
      sourceTrackDbId: 'db-snare',
      createdAt: 1,
    },
    'track:db-fill-b:fill': {
      version: 1,
      fillId: 'fill-b',
      fillName: 'Kick build',
      fillPrompt: null,
      unitOrder: 1,
      role: 'kick',
      sourceTrackDbId: 'db-kick',
      createdAt: 2,
    },
  };
  const FILL_HANDLES = [
    ...GROOVE,
    { id: 'eng-fill-a', dbId: 'db-fill-a', name: 'Fill 1 · snare', role: 'snare' },
    { id: 'eng-fill-b', dbId: 'db-fill-b', name: 'Fill 2 · kick', role: 'kick' },
  ];

  it('lists the scene fills with 1-based numbers and sounds', async () => {
    const { host } = makeFillHost({ grooveHandles: FILL_HANDLES, sceneData: EXISTING_FILL_DATA });
    const result = await run({ action: 'list' }, host);
    expect(result.success).toBe(true);
    const fills = (result.changes as { fills: Array<{ number: number; name: string; sounds: string[] }> }).fills;
    expect(fills).toHaveLength(2);
    expect(fills[0]).toMatchObject({ number: 1, name: 'Snare rush', sounds: ['snare'] });
    expect(fills[1]).toMatchObject({ number: 2, name: 'Kick build', sounds: ['kick'] });
  });

  it('removes a fill by number: ungroups the UNIT, deletes tracks + scene data', async () => {
    const { host, spies, sceneData } = makeFillHost({
      grooveHandles: FILL_HANDLES,
      sceneData: EXISTING_FILL_DATA,
    });
    const result = await run({ action: 'remove', fill: '2' }, host);
    expect(result.success).toBe(true);
    expect(spies.removeTrackAlternative).toHaveBeenCalledWith('eng-fill-b', { unit: true });
    expect(spies.deleteTrack).toHaveBeenCalledWith('eng-fill-b');
    expect(sceneData['track:db-fill-b:fill']).toBeUndefined();
    // The other fill stands.
    expect(sceneData['track:db-fill-a:fill']).toBeDefined();
  });

  it('regenerates a same-shape fill in place (no track churn)', async () => {
    const { host, spies } = makeFillHost({
      grooveHandles: FILL_HANDLES,
      sceneData: EXISTING_FILL_DATA,
      llmResponses: [SNARE_FILL_LLM],
    });
    const result = await run({ action: 'regenerate', fill: 'Snare rush' }, host);
    expect(result.success).toBe(true);
    expect(spies.createTrack).not.toHaveBeenCalled();
    expect(spies.deleteTrack).not.toHaveBeenCalled();
    expect(spies.writeMidiClip).toHaveBeenCalledWith(
      'eng-fill-a',
      expect.objectContaining({ tempo: 120 })
    );
  });

  it('rejects an unknown fill selector with a list pointer', async () => {
    const { host } = makeFillHost({ grooveHandles: FILL_HANDLES, sceneData: EXISTING_FILL_DATA });
    const result = await run({ action: 'remove', fill: 'nope' }, host);
    expect(result.success).toBe(false);
    expect(result.message).toContain('action=list');
  });
});
