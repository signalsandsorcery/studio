/**
 * @jest-environment node
 *
 * Trial 1 round 2 (output.log ~1478 onwards, ~13,800 pairs in an hour): on a core project the legacy load-to-engine
 * passes answered "No project bound" (`success: false`), and LoopWorkstation retried on every update. They now answer
 * a terminal success (`coreProject: true`, nothing loaded); a legacy-engine project is untouched.
 */
import { describe, expect, it } from '@jest/globals';
import { coreLoadSkip } from '../core-load-skip';
import { setCoreProjectOpening, setCurrentCoreProject } from '../../../services/core-project-state';

describe('coreLoadSkip', () => {
  it('a legacy-engine project: null (the pass runs as before)', () => {
    expect(coreLoadSkip('synth', () => false)).toBeNull();
    expect(coreLoadSkip('audio', () => false)).toBeNull();
  });

  it('a core project: a terminal success with nothing loaded (LoopWorkstation marks the initial load applied)', () => {
    for (const kind of ['synth', 'audio'] as const) {
      const r = coreLoadSkip(kind, () => true);
      expect(r).toMatchObject({ success: true, tracksLoaded: 0, totalTracks: 0, coreProject: true });
      expect(r).not.toHaveProperty('error');
      expect(r?.message).toContain(kind);
    }
  });

  it('defaults to the core project state (none open in this test process)', () => {
    expect(coreLoadSkip('synth')).toBeNull();
  });

  it('red team AMEND 2: a core open IN FLIGHT (or its rollback to a legacy project) skips nothing (D-418)', () => {
    setCoreProjectOpening(true);
    try {
      expect(coreLoadSkip('synth')).toBeNull();
      expect(coreLoadSkip('audio')).toBeNull();
    } finally {
      setCoreProjectOpening(false);
    }
  });

  it('an ADOPTED core project skips', () => {
    setCurrentCoreProject({
      id: 'core:/m/U.sasproject', path: '/m/U.sasproject', uuid: 'u', name: 'U', tempo: 120, mode: 'readWrite',
      readOnly: false, readOnlyWhy: null, seq: 0, committed: { generation: 1, lastSeq: 0 }, notices: [], openedAt: 0,
    });
    try {
      expect(coreLoadSkip('synth')).toMatchObject({ coreProject: true });
    } finally {
      setCurrentCoreProject(null);
    }
  });
});
