/**
 * Chat-agent generate handlers — sibling-track sighting.
 *
 * The drum + instrument generate skill handlers were historically BLIND to
 * concurrent tracks (bare `User request: "..."` prompts), so agent-generated
 * parts couldn't lock to the bassline the way panel-generated parts do.
 * These tests pin the fix: both handlers call host.getGenerationContext and
 * prepend the shared formatConcurrentTracks block to the LLM user prompt.
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyMock = any;

// The handlers import DB-touching helpers; stub them at module level like
// plugin-skill-handlers.test.ts does.
const mockDb = { prepare: jest.fn<AnyMock>() };
jest.mock('../../tools/lib/sample-track-prereqs', () => ({
  resolveSampleTrack: jest.fn(),
}));

import { getSkillRegistration } from '../plugin-skill-handlers';
import type { PluginHost, PluginGenerationContext } from '../../../shared/types/plugin-sdk.types';

const DRUM = '@signalsandsorcery/drum-generator';
const INSTRUMENT = '@signalsandsorcery/instrument-generator';

/** A scene with one saved bass sibling the LLM should see. */
const SIGHTED_CONTEXT: PluginGenerationContext = {
  chordProgression: {
    key: { tonic: 'C', mode: 'minor' },
    chordsWithTiming: [{ symbol: 'Cm', startQn: 0, endQn: 8 }],
    genre: 'dnb',
  },
  concurrentTracks: [
    {
      trackId: 'eng-bass',
      dbId: 'db-bass',
      name: 'Deep Bass',
      role: 'bass',
      presetCategory: null,
      prompt: 'rolling sub',
      originalNoteCount: 2,
      notesByChord: [
        {
          chord: 'Cm',
          chordRangeQn: [0, 8],
          notes: [
            { pitch: 36, startBeat: 0, durationBeats: 1, velocity: 100 },
            { pitch: 43, startBeat: 4, durationBeats: 1, velocity: 90 },
          ],
        },
      ],
    },
  ],
};

function makeHost(): { host: PluginHost; generateWithLLM: jest.Mock } {
  const generateWithLLM = jest.fn<AnyMock>().mockResolvedValue({
    // Unparseable → the handler fails AFTER the LLM call; these tests only
    // assert what the model was SHOWN, not the downstream write path.
    content: 'not-json',
    tokensUsed: 1,
    model: 'test',
  });
  const host = {
    createTrack: jest.fn<AnyMock>().mockResolvedValue({ id: 'eng-new', name: 'track', dbId: 'db-new' }),
    deleteTrack: jest.fn<AnyMock>().mockResolvedValue(undefined),
    // Drum sibling pinning reads the plugin's track list — empty here, so no
    // pins and the single-arg getGenerationContext assertion below holds.
    getPluginTracks: jest.fn<AnyMock>().mockResolvedValue([]),
    getMusicalContext: jest.fn<AnyMock>().mockResolvedValue({
      key: 'C', mode: 'minor', bpm: 120, bars: 4, genre: null,
      timeSignature: '4/4', chordProgression: [], contractPrompt: null,
    }),
    getGenerationContext: jest.fn<AnyMock>().mockResolvedValue(SIGHTED_CONTEXT),
    generateWithLLM,
    postProcessMidi: jest.fn<AnyMock>(async (notes: unknown) => notes),
    writeMidiClip: jest.fn<AnyMock>().mockResolvedValue({}),
    setTrackRole: jest.fn<AnyMock>().mockResolvedValue(undefined),
    getSamplePackRoot: jest.fn<AnyMock>().mockResolvedValue('/fake/root'),
    listAudioFiles: jest.fn<AnyMock>().mockResolvedValue(['/fake/root/kick/k1.wav']),
    readTextFile: jest.fn<AnyMock>().mockResolvedValue(null),
  } as unknown as PluginHost;
  return { host, generateWithLLM };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDb.prepare.mockReturnValue({
    all: jest.fn<AnyMock>().mockReturnValue([]),
    get: jest.fn<AnyMock>().mockReturnValue(undefined),
  });
});

describe.each([
  [DRUM, 'generate_drums', 'eng-new'],
  [INSTRUMENT, 'generate_instrument', 'eng-new'],
])('%s %s sees siblings', (pluginId, skillId, newTrackEngineId) => {
  it('prepends the concurrent-tracks block (with sibling notes) to the LLM user prompt', async () => {
    const { host, generateWithLLM } = makeHost();
    const reg = getSkillRegistration(pluginId, skillId);
    expect(reg).toBeTruthy();

    await reg!.handler({ prompt: 'something groovy' }, host);

    expect(generateWithLLM).toHaveBeenCalledTimes(1);
    const request = generateWithLLM.mock.calls[0][0] as { user: string };
    // The shared formatter's block, ahead of the user request…
    expect(request.user).toContain('Concurrent tracks in scene (already generated):');
    expect(request.user).toContain('role=bass');
    expect(request.user).toContain('name="Deep Bass"');
    expect(request.user).toContain('"pitch":36');
    expect(request.user.indexOf('Concurrent tracks in scene'))
      .toBeLessThan(request.user.indexOf('User request:'));
    // …and the freshly created track is excluded from its own context read.
    const hostWithSpy = host as unknown as { getGenerationContext: jest.Mock };
    expect(hostWithSpy.getGenerationContext).toHaveBeenCalledWith(newTrackEngineId);
  });
});
