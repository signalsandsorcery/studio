/**
 * generate_drums — drum-interplay Phase A on the agent path.
 *
 * Pins three behaviors added together:
 *   1. Meter drift fix: the system prompt is built with the scene's time
 *      signature (this path historically always prompted in 4/4).
 *   2. Sibling pinning: every other drum-plugin track is passed as a
 *      budget-exempt pinTrackDbIds reference so busy scenes can't drop
 *      the very layers the pattern must interlock with.
 *   3. Shared user-prompt builder: the agent path emits the role-CHOICE
 *      line (target role is unknown pre-generation on this path).
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyMock = any;

const mockDb = { prepare: jest.fn<AnyMock>() };
jest.mock('../../tools/lib/sample-track-prereqs', () => ({
  resolveSampleTrack: jest.fn(),
}));

import { getSkillRegistration } from '../plugin-skill-handlers';
import type { PluginHost, PluginGenerationContext } from '../../../shared/types/plugin-sdk.types';

const DRUM = '@signalsandsorcery/drum-generator';

/** One kick sibling already in the scene. */
const KICK_SIBLING_CONTEXT: PluginGenerationContext = {
  chordProgression: {
    key: { tonic: 'C', mode: 'minor' },
    chordsWithTiming: [{ symbol: 'Cm', startQn: 0, endQn: 12 }],
    genre: null,
  },
  concurrentTracks: [
    {
      trackId: 'eng-kick',
      dbId: 'db-kick',
      name: 'Kick',
      role: 'kick',
      presetCategory: null,
      prompt: 'boom',
      originalNoteCount: 1,
      notesByChord: [
        {
          chord: 'Cm',
          chordRangeQn: [0, 12],
          notes: [{ pitch: 60, startBeat: 0, durationBeats: 0.25, velocity: 110 }],
        },
      ],
    },
  ],
};

function makeHost(): { host: PluginHost; generateWithLLM: jest.Mock; getGenerationContext: jest.Mock } {
  const generateWithLLM = jest.fn<AnyMock>().mockResolvedValue({
    // Unparseable → handler fails AFTER the LLM call; we only assert what
    // the model was shown and how the context was requested.
    content: 'not-json',
    tokensUsed: 1,
    model: 'test',
  });
  const getGenerationContext = jest.fn<AnyMock>().mockResolvedValue(KICK_SIBLING_CONTEXT);
  const host = {
    createTrack: jest.fn<AnyMock>().mockResolvedValue({ id: 'eng-new', name: 'track', dbId: 'db-new' }),
    deleteTrack: jest.fn<AnyMock>().mockResolvedValue(undefined),
    getMusicalContext: jest.fn<AnyMock>().mockResolvedValue({
      key: 'C', mode: 'minor', bpm: 96, bars: 4, genre: null,
      timeSignature: '6/8', chordProgression: [], contractPrompt: null,
    }),
    // Two siblings (kick + tom-hi) plus the freshly created track itself,
    // which must be excluded from its own pins.
    getPluginTracks: jest.fn<AnyMock>().mockResolvedValue([
      { id: 'eng-new', name: 'track', dbId: 'db-new' },
      { id: 'eng-kick', name: 'Kick', dbId: 'db-kick', role: 'kick' },
      { id: 'eng-tom', name: 'Tom Hi', dbId: 'db-tom', role: 'tom-hi' },
    ]),
    getGenerationContext,
    generateWithLLM,
    postProcessMidi: jest.fn<AnyMock>(async (notes: unknown) => notes),
    writeMidiClip: jest.fn<AnyMock>().mockResolvedValue({}),
    setTrackRole: jest.fn<AnyMock>().mockResolvedValue(undefined),
    getSamplePackRoot: jest.fn<AnyMock>().mockResolvedValue('/fake/root'),
    listAudioFiles: jest.fn<AnyMock>().mockResolvedValue(['/fake/root/kick/k1.wav']),
    readTextFile: jest.fn<AnyMock>().mockResolvedValue(null),
  } as unknown as PluginHost;
  return { host, generateWithLLM, getGenerationContext };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDb.prepare.mockReturnValue({
    all: jest.fn<AnyMock>().mockReturnValue([]),
    get: jest.fn<AnyMock>().mockReturnValue(undefined),
  });
});

describe('generate_drums — drum-interplay Phase A (agent path)', () => {
  it('builds the system prompt with the scene meter (6/8, not legacy 4/4)', async () => {
    const { host, generateWithLLM } = makeHost();
    await getSkillRegistration(DRUM, 'generate_drums')!.handler({ prompt: 'toms' }, host);

    expect(generateWithLLM).toHaveBeenCalledTimes(1);
    const request = generateWithLLM.mock.calls[0][0] as { system: string };
    expect(request.system).toContain('The scene is in 6/8, NOT 4/4');
    expect(request.system).toContain('Time signature 6/8 — meter rules:');
    // The interplay bullets ride along on every meter path.
    expect(request.system).toContain('One drummer, one kit');
  });

  it('pins every sibling drum track (excluding the new track itself)', async () => {
    const { host, getGenerationContext } = makeHost();
    await getSkillRegistration(DRUM, 'generate_drums')!.handler({ prompt: 'toms' }, host);

    expect(getGenerationContext).toHaveBeenCalledWith('eng-new', {
      pinTrackDbIds: ['db-kick', 'db-tom'],
    });
  });

  it('emits the shared role-CHOICE line when siblings exist (target role unknown)', async () => {
    const { host, generateWithLLM } = makeHost();
    await getSkillRegistration(DRUM, 'generate_drums')!.handler({ prompt: 'toms' }, host);

    const request = generateWithLLM.mock.calls[0][0] as { user: string };
    expect(request.user).toContain("First choose this layer's role — prefer a kit piece NOT already covered");
    expect(request.user).toContain('User request: "toms"');
    // Concurrent block still leads the prompt.
    expect(request.user.indexOf('Concurrent tracks in scene')).toBeGreaterThanOrEqual(0);
    expect(request.user.indexOf('Concurrent tracks in scene')).toBeLessThan(request.user.indexOf('User request:'));
  });
});
