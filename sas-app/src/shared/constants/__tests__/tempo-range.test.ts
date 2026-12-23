import { describe, it, expect } from '@jest/globals';
import { TEMPO_MAX_BPM, TEMPO_MIN_BPM, isTempoInRange, tempoRangeDetails, tempoRangeMessage } from '../tempo-range';
import { MAX_ENGINE_BPM, MIN_ENGINE_BPM } from '../../utils/bpm-clamp';

describe('the project tempo range (one owner)', () => {
  it("is the core's 20-300, and the clamp helpers read it", () => {
    expect([TEMPO_MIN_BPM, TEMPO_MAX_BPM]).toEqual([20, 300]);
    expect([MIN_ENGINE_BPM, MAX_ENGINE_BPM]).toEqual([TEMPO_MIN_BPM, TEMPO_MAX_BPM]);
  });
  it('takes the ends and refuses everything outside or not a finite number', () => {
    for (const ok of [20, 120, 300]) expect(isTempoInRange(ok)).toBe(true);
    for (const bad of [19.9, 300.1, 960, -1, Number.NaN, Number.POSITIVE_INFINITY, '120', undefined, null]) expect(isTempoInRange(bad)).toBe(false);
  });
  it('has one message and the core error shape', () => {
    expect(tempoRangeMessage(400)).toBe('Tempo must be between 20 and 300 BPM (got 400)');
    expect(tempoRangeDetails(19.9)).toEqual({ code: 'TEMPO_OUT_OF_RANGE', pointer: '/bpm', min: 20, max: 300, bpm: 19.9 });
  });
});
