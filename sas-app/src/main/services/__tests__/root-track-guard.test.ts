/**
 * Tests for Root Track Guard
 *
 * Verifies that assertTrackInScene and auditAllTracksForRoot
 * correctly detect tracks at ROOT level (no parent scene).
 */

import type { BridgeResult, TrackInfo } from '../../../audio-engine/bridge-interface';

// --- Mock engine ---

const mockGetTrackInfo = jest.fn<Promise<BridgeResult<TrackInfo>>, [string]>();
const mockGetTrackList = jest.fn<Promise<BridgeResult<TrackInfo[]>>, []>();

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async (): Promise<{
    getTrackInfo: typeof mockGetTrackInfo;
    getTrackList: typeof mockGetTrackList;
  }> => ({
    getTrackInfo: mockGetTrackInfo,
    getTrackList: mockGetTrackList,
  }),
}));

import { assertTrackInScene, auditAllTracksForRoot } from '../root-track-guard';

// Suppress console.error in tests
beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  mockGetTrackInfo.mockReset();
  mockGetTrackList.mockReset();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('assertTrackInScene', () => {
  it('returns true when track has a parentId', async () => {
    mockGetTrackInfo.mockResolvedValue({
      ok: true,
      data: {
        id: 'track-1',
        index: 0,
        name: 'sas-abc1',
        muted: false,
        solo: false,
        volume: 0.75,
        pan: 0,
        parentId: 'scene-folder-123',
      },
    });

    const result = await assertTrackInScene('track-1', 'Test');
    expect(result).toBe(true);
  });

  it('returns false when track has empty parentId (ROOT)', async () => {
    mockGetTrackInfo.mockResolvedValue({
      ok: true,
      data: {
        id: 'track-1',
        index: 0,
        name: 'sas-abc1',
        muted: false,
        solo: false,
        volume: 0.75,
        pan: 0,
        parentId: '',
      },
    });

    const result = await assertTrackInScene('track-1', 'Test');
    expect(result).toBe(false);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('CRITICAL: Track track-1')
    );
  });

  it('returns false when track has undefined parentId (ROOT)', async () => {
    mockGetTrackInfo.mockResolvedValue({
      ok: true,
      data: {
        id: 'track-1',
        index: 0,
        name: 'sas-abc1',
        muted: false,
        solo: false,
        volume: 0.75,
        pan: 0,
      },
    });

    const result = await assertTrackInScene('track-1', 'Test');
    expect(result).toBe(false);
  });

  it('returns false when engine call fails', async () => {
    mockGetTrackInfo.mockResolvedValue({
      ok: false,
      error: 'Track not found',
    });

    const result = await assertTrackInScene('track-999', 'Test');
    expect(result).toBe(false);
  });

  it('returns false when engine throws', async () => {
    mockGetTrackInfo.mockRejectedValue(new Error('Connection lost'));

    const result = await assertTrackInScene('track-1', 'Test');
    expect(result).toBe(false);
  });
});

describe('auditAllTracksForRoot', () => {
  it('returns empty array when all tracks have parents', async () => {
    mockGetTrackList.mockResolvedValue({
      ok: true,
      data: [
        { id: 't1', index: 0, name: 'a', muted: false, solo: false, volume: 0.75, pan: 0, parentId: 'scene-1' },
        { id: 't2', index: 1, name: 'b', muted: false, solo: false, volume: 0.75, pan: 0, parentId: 'scene-1' },
      ],
    });

    const result = await auditAllTracksForRoot();
    expect(result).toEqual([]);
  });

  it('returns ROOT track IDs', async () => {
    mockGetTrackList.mockResolvedValue({
      ok: true,
      data: [
        { id: 't1', index: 0, name: 'a', muted: false, solo: false, volume: 0.75, pan: 0, parentId: 'scene-1' },
        { id: 't2', index: 1, name: 'orphan', muted: false, solo: false, volume: 0.75, pan: 0, parentId: '' },
        { id: 't3', index: 2, name: 'also-orphan', muted: false, solo: false, volume: 0.75, pan: 0 },
      ],
    });

    const result = await auditAllTracksForRoot();
    expect(result).toEqual(['t2', 't3']);
    expect(console.error).toHaveBeenCalledTimes(2);
  });

  it('returns empty array when engine call fails', async () => {
    mockGetTrackList.mockResolvedValue({ ok: false, error: 'fail' });

    const result = await auditAllTracksForRoot();
    expect(result).toEqual([]);
  });
});
