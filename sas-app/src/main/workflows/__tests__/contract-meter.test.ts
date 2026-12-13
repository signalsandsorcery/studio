/**
 * applyContractMeter (Migration 078, P6) — the prompt-won meter apply for
 * contract flows, including the LOCKED-scene refusal: a conflicting prompt
 * meter on a scene that already has tracks must produce a validation_failed
 * remediation naming BOTH meters and the two escape hatches.
 *
 * setSceneTimeSignature is mocked at the service boundary (the same seam
 * compose-contract-tool.test.ts mocks); its own DB behavior is covered by
 * the scene-service suite's 4-reason matrix.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

jest.mock('../../services/scene-service', () => ({
  setSceneTimeSignature: jest.fn(),
}));

import { setSceneTimeSignature } from '../../services/scene-service';
import { applyContractMeter } from '../contract-meter';

const mockSet = setSceneTimeSignature as jest.MockedFunction<typeof setSceneTimeSignature>;

beforeEach(() => {
  jest.clearAllMocks();
});

describe('applyContractMeter', () => {
  it('no requested meter → no-op (no service call)', () => {
    const out = applyContractMeter('scene-1', undefined, '4/4');
    expect(out).toEqual({ applied: false, timeSignature: '4/4' });
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('same meter → no-op (no service call, progression preserved)', () => {
    const out = applyContractMeter('scene-1', '3/4', '3/4');
    expect(out).toEqual({ applied: false, timeSignature: '3/4' });
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('track-free scene → applies the prompt meter', () => {
    mockSet.mockReturnValueOnce({ success: true, timeSignature: '3/4' });
    const out = applyContractMeter('scene-1', '3/4', '4/4');
    expect(out.applied).toBe(true);
    expect(out.timeSignature).toBe('3/4');
    expect(out.refusal).toBeUndefined();
    expect(mockSet).toHaveBeenCalledWith('scene-1', '3/4');
  });

  it('LOCKED scene + conflicting prompt meter → validation_failed refusal naming BOTH meters', () => {
    mockSet.mockReturnValueOnce({
      success: false,
      error: 'Cannot change the time signature on a scene that already has tracks',
      reason: 'has_tracks',
    });
    const out = applyContractMeter('scene-1', '3/4', '4/4');
    expect(out.applied).toBe(false);
    expect(out.timeSignature).toBe('4/4'); // scene keeps its meter
    expect(out.refusal).toBeDefined();
    expect(out.refusal!.category).toBe('validation_failed');
    const text = `${out.refusal!.reason} ${out.refusal!.fix}`;
    expect(text).toContain('3/4');
    expect(text).toContain('4/4');
    expect(text).toContain('locked');
    // The two escape hatches: delete tracks, or a new scene in the meter.
    expect(out.refusal!.fix).toContain('Delete the scene\'s tracks');
    expect(out.refusal!.fix).toContain('scene_create timeSignature="3/4"');
  });

  it('other failures → warn-and-continue outcome (no refusal)', () => {
    mockSet.mockReturnValueOnce({ success: false, error: 'Scene not found in current project', reason: 'not_found' });
    const out = applyContractMeter('scene-1', '3/4', '4/4');
    expect(out.applied).toBe(false);
    expect(out.refusal).toBeUndefined();
    expect(out.warning).toContain('Scene not found');
    expect(out.timeSignature).toBe('4/4');
  });
});
