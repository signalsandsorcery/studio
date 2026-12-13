/**
 * #591 (REAPER field design, row 6): song metadata's engine project id is `engineProjectGuid`. Older song files carry it
 * as `reaperProjectGuid`; parsing reads the old key onto the new one, never dropping it (zod strips unknown keys).
 */
import { validateSong } from '../song-schema';

const BASE = {
  id: 's1', name: 'Song', bpm: 120, key: { tonic: 'C', mode: 'major' },
  sections: {}, arrangement: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};
const project = (extra: Record<string, unknown>) => ({
  ...BASE,
  metadata: { loopWorkstationProject: { projectId: 'p1', createdAt: 'c', updatedAt: 'u', ...extra } },
});

describe('song metadata: engineProjectGuid, with the legacy key still read', () => {
  it('an old-shaped file (reaperProjectGuid) keeps its value under engineProjectGuid', () => {
    const song = validateSong(project({ reaperProjectGuid: '{OLD-GUID}' }));
    expect(song.metadata?.loopWorkstationProject).toEqual({ projectId: 'p1', createdAt: 'c', updatedAt: 'u', engineProjectGuid: '{OLD-GUID}' });
  });

  it('a new-shaped file keeps engineProjectGuid; the new key wins over a stray legacy one', () => {
    expect(validateSong(project({ engineProjectGuid: 'NEW' })).metadata?.loopWorkstationProject?.engineProjectGuid).toBe('NEW');
    expect(validateSong(project({ engineProjectGuid: 'NEW', reaperProjectGuid: 'OLD' })).metadata?.loopWorkstationProject?.engineProjectGuid).toBe('NEW');
  });

  it('no id at all stays absent', () => {
    expect(validateSong(project({})).metadata?.loopWorkstationProject?.engineProjectGuid).toBeUndefined();
  });
});
