/**
 * S-483 r3 (S2 re-read S-A, on S3 r3's resolver gate): while a core project is being opened, the selector resolvers and
 * the bound-project lookup refuse every action with a retryable "still opening", never answering from the legacy DB
 * (which still holds the outgoing project). Outside the window the S3 gate is unchanged.
 */
import { afterEach, describe, expect, it } from '@jest/globals';
import { coreBoundProjectFor, coreResolverRefusal } from '../resolver-source';
import { setCoreProjectOpening, setCurrentCoreProject } from '../../../services/core-project-state';

afterEach(() => {
  setCoreProjectOpening(false);
  setCurrentCoreProject(null);
});

describe('resolver gate during a core open (S-483 S-A)', () => {
  it('no core project and no open in flight: the legacy path runs (null), as before', () => {
    expect(coreResolverRefusal('scene_set_tempo')).toBeNull();
    expect(coreBoundProjectFor('sas_inspect_project')).toBeNull();
  });

  it('while opening: every action, reads included, is refused as retryable "still opening"', () => {
    setCoreProjectOpening(true);
    for (const r of [coreResolverRefusal('scene_set_tempo'), coreResolverRefusal('sas_inspect_project'), coreBoundProjectFor('sas_inspect_project')]) {
      expect(r).toMatchObject({ ok: false, errorResult: { success: false, error: 'PROJECT_STILL_LOADING' } });
      expect(r && !r.ok ? r.errorResult.remediation : null).toMatchObject({ retryable: true });
    }
  });
});

describe('a tool that only reads the open document', () => {
  it.each(['ableton_export_scene', 'ableton_export_project'])('%s is not refused on a project of the engine', (action) => {
    setCurrentCoreProject({ id: 'core:x', uuid: 'x', name: 'X' } as never);
    expect(coreResolverRefusal(action)).toBeNull();
    expect(coreBoundProjectFor(action)).not.toMatchObject({ errorResult: { error: 'unsupported_in_core_project' } });
    expect(coreBoundProjectFor('another_tool')).toMatchObject({ errorResult: { error: 'unsupported_in_core_project' } });
  });
});
