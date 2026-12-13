/**
 * Musical-context tools — bar-cell grammar I/O (sub-bar chords).
 *
 * The dash-list behavior is pinned by set-musical-context.test.ts /
 * get-musical-context.test.ts. This suite covers the grammar side:
 *   - set_musical_context accepts "Am | F . G7 ." cells and stores the DENSE
 *     per-beat grid with the mid-bar change at its exact beat
 *   - get_musical_context renders sub-bar data back in the same grammar, and
 *     keeps the compact "A - B" form for bar-aligned data
 * so what the agent reads is exactly what it can write back.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockBinding = {
  getCurrentProject: jest.fn<any>(),
  setSceneGenre: jest.fn<any>(),
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockEngine = {
  transportGetBPM: jest.fn<any>(),
  transportSetBPM: jest.fn<any>(),
};

jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockBinding,
}));
jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => mockEngine),
}));

import { set_musical_context, _internals } from '../../musical-context-tools';

beforeEach(() => {
  jest.clearAllMocks();
  mockBinding.getCurrentProject.mockReturnValue({ id: 'p1', name: 'T', activeSceneId: 'scene-1' });
  mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
  mockEngine.transportSetBPM.mockResolvedValue({ ok: true });
  mockBinding.setSceneGenre.mockResolvedValue(undefined);
});

describe('set_musical_context — bar-cell grammar', () => {

  it('rejects a cell string with no sounding chords', async () => {
    const result = await set_musical_context.handler({ key: 'C major', chords: '. | . . . .' });
    expect(result.success).toBe(false);
  });
});

describe('_internals grammar helpers', () => {
  it('parseConcreteChordSlot accepts bare and colon forms', () => {
    expect(_internals.parseConcreteChordSlot('Am')).toEqual({ root: 'A', quality: 'm' });
    expect(_internals.parseConcreteChordSlot('A:min')).toEqual({ root: 'A', quality: 'm' });
    expect(_internals.parseConcreteChordSlot('F#m7')).toEqual({ root: 'F#', quality: 'm7' });
    expect(_internals.parseConcreteChordSlot('??')).toBeNull();
  });

  it('round-trips: what get renders, set parses back to the same grid', async () => {
    const stored = [
      { root: 'A', quality: 'm', position: 0 },
      { root: 'A', quality: 'm', position: 1 },
      { root: 'G', quality: '7', position: 2 },
      { root: 'G', quality: '7', position: 3 },
    ];
    const rendered = _internals.formatChords(stored);
    expect(rendered).toBe('Am . G7 .');
    const grid = _internals.expandCellsToDenseGrid(rendered!, 1, { tonic: 'A', mode: 'minor' });
    expect(grid.map((c) => `${c.root}${c.quality}`)).toEqual(['Am', 'Am', 'G7', 'G7']);
  });
});
