/**
 * Track-freeze service: the freeze hash recipe version (deep-freeze-and-export.md Phase 1, §4-§5).
 *
 * #591 C: the music-database freeze path (render, stem install, unfreeze, retention, discard, prune, the scene
 * aggregates) is gone; freeze and unfreeze run on core-track-freeze.ts (core-track-freeze.s578.test.ts). What stays
 * here is the hash pin, which the core freeze shares (`freezeHashOf`).
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';

const mockCoreOpen = jest.fn<() => boolean>();
const mockCoreFreeze = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockCoreUnfreeze = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockCoreState = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetDatabase = jest.fn<() => never>();
jest.mock('../core-project-state', () => ({ isCoreProjectOpen: () => mockCoreOpen() }));
jest.mock('../core-track-freeze', () => ({
  CoreFreezeError: class CoreFreezeError extends Error {},
  coreFreezeTrack: (...a: unknown[]) => mockCoreFreeze(...a),
  coreUnfreezeTrack: (...a: unknown[]) => mockCoreUnfreeze(...a),
  coreTrackFreezeState: (...a: unknown[]) => mockCoreState(...a),
}));

import {
  freezeHashOf,
  freezeTrackByEngineId,
  getTrackFreezeStateByEngineId,
  unfreezeTrackByEngineId,
  TrackFreezeError,
} from '../track-freeze-service';
import { md5OfString } from '../bundle-integrity';

const DIVA_ID = 'VST3-Diva-1234';

describe('track-freeze-service', () => {
  it('freeze hash is pinned at v4 — every pre-trim (possibly clipped) stem reads stale', () => {
    const components = {
      role: 'lead',
      instrument: DIVA_ID,
      presetHash: 'p',
      midiHash: 'm',
      fxBlobHash: null,
      instrumentName: 'Diva',
    };
    // v4 is the current recipe version; the v3 value must NEVER come back —
    // v3-era stems were written without trim protection and may carry baked
    // 24-bit clipping, so a hash "match" against them must read stale.
    expect(freezeHashOf(components)).toBe(md5OfString(JSON.stringify({ v: 4, ...components })));
    expect(freezeHashOf(components)).not.toBe(md5OfString(JSON.stringify({ v: 3, ...components })));
  });

  describe('#591 C: no core project open → refused before anything runs (never the music database)', () => {
    beforeEach(() => {
      mockCoreOpen.mockReset().mockReturnValue(false);
      for (const m of [mockCoreFreeze, mockCoreUnfreeze, mockCoreState, mockGetDatabase]) m.mockReset();
    });

    it.each([
      ['freeze', (): Promise<unknown> => freezeTrackByEngineId('t1')],
      ['unfreeze', (): Promise<unknown> => unfreezeTrackByEngineId('t1')],
      ['state', (): Promise<unknown> => getTrackFreezeStateByEngineId('t1')],
    ])('%s', async (_what: string, run: () => Promise<unknown>) => {
      const err = await run().then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(TrackFreezeError);
      expect((err as TrackFreezeError).code).toBe('engine_error');
      expect((err as TrackFreezeError).message).toBe('No project is open');
      expect(mockCoreFreeze).not.toHaveBeenCalled();
      expect(mockCoreUnfreeze).not.toHaveBeenCalled();
      expect(mockCoreState).not.toHaveBeenCalled();
      expect(mockGetDatabase).not.toHaveBeenCalled();
    });

    it('a core project open: the core runs (the fork is the only path)', async () => {
      mockCoreOpen.mockReturnValue(true);
      mockCoreState.mockResolvedValue({ frozen: false });
      await expect(getTrackFreezeStateByEngineId('t1')).resolves.toEqual({ frozen: false });
      expect(mockCoreState).toHaveBeenCalledWith('t1');
    });
  });
});
