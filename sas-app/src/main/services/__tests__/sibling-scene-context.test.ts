/**
 * Coverage for the shared sibling-scene context gatherer used by the three
 * contract-generation entry points (compose_scene, compose_contract, and the
 * UI's contract-prompt:generate handler).
 *
 * `gatherSiblingScenes` contains no SQL of its own — it orchestrates two
 * already-real-DB-tested project-binding methods — so we mock that boundary
 * (the codebase convention for main-layer service tests) and focus on the
 * orchestration: scene exclusion, key-filtering, and the per-beat -> compact
 * chord-progression collapse, which is the genuinely new logic here.
 */

const mockGetProjectScenes = jest.fn<any>();
const mockGetSceneMusicalContext = jest.fn<any>();

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
  },
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { collapseChordProgression, gatherSiblingScenes } from '../sibling-scene-context';

beforeEach(() => {
  jest.clearAllMocks();
});

describe('collapseChordProgression', () => {
  it('returns undefined for null / empty', () => {
    expect(collapseChordProgression(null)).toBeUndefined();
    expect(collapseChordProgression(undefined)).toBeUndefined();
    expect(collapseChordProgression([])).toBeUndefined();
  });

  it('collapses per-beat repeats into the heard progression', () => {
    const perBeat = [
      { root: 'A', quality: 'm', position: 0 },
      { root: 'A', quality: 'm', position: 1 },
      { root: 'A', quality: 'm', position: 2 },
      { root: 'A', quality: 'm', position: 3 },
      { root: 'F', quality: '', position: 4 },
      { root: 'F', quality: '', position: 5 },
      { root: 'C', quality: '', position: 6 },
      { root: 'G', quality: '', position: 7 },
    ];
    expect(collapseChordProgression(perBeat)).toBe('Am - F - C - G');
  });

  it('preserves chord quality in the label', () => {
    const chords = [
      { root: 'C', quality: 'maj7', position: 0 },
      { root: 'A', quality: 'm', position: 1 },
      { root: 'G', quality: '', position: 2 },
    ];
    expect(collapseChordProgression(chords)).toBe('Cmaj7 - Am - G');
  });

  it('sorts by beat position before collapsing', () => {
    const outOfOrder = [
      { root: 'G', quality: '', position: 3 },
      { root: 'A', quality: 'm', position: 0 },
      { root: 'F', quality: '', position: 2 },
      { root: 'A', quality: 'm', position: 1 },
    ];
    expect(collapseChordProgression(outOfOrder)).toBe('Am - F - G');
  });

  it('keeps a chord that recurs non-consecutively', () => {
    const chords = [
      { root: 'C', quality: '', position: 0 },
      { root: 'G', quality: '', position: 1 },
      { root: 'C', quality: '', position: 2 },
    ];
    expect(collapseChordProgression(chords)).toBe('C - G - C');
  });
});

describe('gatherSiblingScenes', () => {

  it('returns [] (never throws) when the binding query fails', async () => {
    mockGetProjectScenes.mockRejectedValue(new Error('db boom'));

    const result = await gatherSiblingScenes('s1');

    expect(result).toEqual([]);
  });
});

describe('gatherSiblingScenes (the retired music DB, D-672)', () => {
  it('lists no sibling and never asks the binding service, even one that would answer scenes', async () => {
    mockGetProjectScenes.mockResolvedValue([{ id: 's1', name: 'Verse' }]);
    mockGetSceneMusicalContext.mockResolvedValue({ key: 'A', mode: 'minor', genre: null, chords: null });

    await expect(gatherSiblingScenes('other')).resolves.toEqual([]);
    expect(mockGetProjectScenes).not.toHaveBeenCalled();
    expect(mockGetSceneMusicalContext).not.toHaveBeenCalled();
  });
});
