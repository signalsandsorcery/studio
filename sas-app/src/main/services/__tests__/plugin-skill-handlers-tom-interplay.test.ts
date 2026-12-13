/**
 * generate_drums — tom-interplay on the agent path (drum-interplay Phase B).
 *
 * When the generated role is a tom, the handler must persist the authored
 * pattern to `track:<dbId>:tomSource` and run applyTomInterplay through the
 * SAME shared plugin module the panel uses (so the two paths can't drift),
 * skipping transition scenes. Mirrors the hat coverage; new file per the
 * new-tests-over-modified convention.
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyMock = any;

const mockDb = { prepare: jest.fn<AnyMock>() };
jest.mock('../../tools/lib/sample-track-prereqs', () => ({
  resolveSampleTrack: jest.fn(),
}));

import { getSkillRegistration } from '../plugin-skill-handlers';
import { TOM_GROUP_SIG_KEY, tomSourceKey } from '@signalsandsorcery/drum-generator';
import type { PluginHost } from '../../../shared/types/plugin-sdk.types';

const DRUM = '@signalsandsorcery/drum-generator';
const SCENE = 'scene-1';

const TOM_LLM = JSON.stringify({
  notes: [
    { pitch: 60, startBeat: 0, durationBeats: 0.15, velocity: 100 },
    { pitch: 60, startBeat: 2, durationBeats: 0.15, velocity: 90 },
  ],
  role: 'tom-mid',
});

function makeHost(): {
  host: PluginHost;
  sceneData: Map<string, unknown>;
  spies: Record<string, jest.Mock>;
} {
  const sceneData = new Map<string, unknown>();
  const newHandle = { id: 'eng-new', name: 'track', dbId: 'db-new', role: 'tom-mid' };
  const spies: Record<string, jest.Mock> = {
    createTrack: jest.fn<AnyMock>().mockResolvedValue(newHandle),
    deleteTrack: jest.fn<AnyMock>().mockResolvedValue(undefined),
    getMusicalContext: jest.fn<AnyMock>().mockResolvedValue({
      key: 'C', mode: 'minor', bpm: 120, bars: 4, genre: null,
      timeSignature: '4/4', chordProgression: [], contractPrompt: null,
    }),
    getPluginTracks: jest.fn<AnyMock>().mockResolvedValue([newHandle]),
    getGenerationContext: jest.fn<AnyMock>().mockResolvedValue({
      chordProgression: { key: { tonic: 'C', mode: 'minor' }, chordsWithTiming: [], genre: null },
      concurrentTracks: [],
    }),
    generateWithLLM: jest.fn<AnyMock>().mockResolvedValue({ content: TOM_LLM, tokensUsed: 1, model: 'test' }),
    postProcessMidi: jest.fn<AnyMock>(async (notes: unknown) => notes),
    writeMidiClip: jest.fn<AnyMock>().mockResolvedValue({}),
    clearMidi: jest.fn<AnyMock>().mockResolvedValue(undefined),
    setTrackRole: jest.fn<AnyMock>().mockResolvedValue(undefined),
    setTrackDrumKit: jest.fn<AnyMock>().mockResolvedValue(undefined),
    getActiveSceneId: jest.fn<AnyMock>().mockReturnValue(SCENE),
    getSceneData: jest.fn<AnyMock>(async (_scene: string, key: string) => sceneData.get(key) ?? null),
    setSceneData: jest.fn<AnyMock>(async (_scene: string, key: string, value: unknown) => {
      sceneData.set(key, value);
    }),
    deleteSceneData: jest.fn<AnyMock>(async (_scene: string, key: string) => {
      sceneData.delete(key);
    }),
    getSamplePackRoot: jest.fn<AnyMock>().mockResolvedValue('/fake/root'),
    listAudioFiles: jest.fn<AnyMock>().mockResolvedValue(['/fake/root/tom-mid/t1.wav']),
    readTextFile: jest.fn<AnyMock>().mockResolvedValue(null),
  };
  return { host: spies as unknown as PluginHost, sceneData, spies };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDb.prepare.mockReturnValue({
    all: jest.fn<AnyMock>().mockReturnValue([]),
    get: jest.fn<AnyMock>().mockReturnValue(undefined),
  });
});

describe('generate_drums — tom interplay (agent path)', () => {
  it('persists the authored tomSource and applies interplay via the shared module', async () => {
    const { host, sceneData, spies } = makeHost();
    const result = await getSkillRegistration(DRUM, 'generate_drums')!.handler({ prompt: 'mid tom groove' }, host);

    expect(result.success).toBe(true);
    expect(result.changes?.role).toBe('tom-mid');

    // Authored pattern persisted losslessly.
    const source = sceneData.get(tomSourceKey('db-new')) as { version: number; notes: unknown[] };
    expect(source?.version).toBe(1);
    expect(source?.notes).toHaveLength(2);

    // applyTomInterplay ran: group signature written, outcome surfaced.
    expect(sceneData.get(TOM_GROUP_SIG_KEY)).toBe('db-new:tom-mid');
    expect(result.changes?.tomInterplay).toEqual({ rewrittenTracks: 1, suppressedHits: 0 });

    // No hat-style kit re-arm: setTrackDrumKit is only the normal sample
    // load, never a restore:true re-arm.
    const reArms = spies.setTrackDrumKit.mock.calls.filter(
      (call) => (call[1] as { restore?: boolean } | undefined)?.restore === true,
    );
    expect(reArms).toHaveLength(0);
  });

});
