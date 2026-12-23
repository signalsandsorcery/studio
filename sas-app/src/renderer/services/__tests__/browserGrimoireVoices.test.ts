import { describe, it, expect } from '@jest/globals';
import { settleVoices } from '../browserGrimoireSampler';

const ok: PromiseSettledResult<unknown> = { status: 'fulfilled', value: undefined };
const bad = (message: string): PromiseSettledResult<unknown> => ({ status: 'rejected', reason: new Error(message) });

describe('one failed sampler voice does not fail the scene', () => {
  it('a failed voice among working ones is named, and the scene plays', () => {
    const out = settleVoices(['drums', 'bass', 'metronome'], [bad('Track voice unavailable'), ok, ok]);
    expect(out.fatal).toBeUndefined();
    expect(out.failed).toEqual([{ trackId: 'drums', error: 'Track voice unavailable' }]);
  });

  it('every voice failing fails the scene with the first cause', () => {
    const out = settleVoices(['drums', 'bass'], [bad('Sampler unavailable'), bad('Sampler startup timed out')]);
    expect(out.fatal).toEqual(new Error('Sampler unavailable'));
    expect(out.failed.map((f) => f.trackId)).toEqual(['drums', 'bass']);
  });

  it('no voices and no failures is a clean scene', () => {
    expect(settleVoices([], [])).toEqual({ failed: [] });
    expect(settleVoices(['a'], [ok])).toEqual({ failed: [] });
  });
});
