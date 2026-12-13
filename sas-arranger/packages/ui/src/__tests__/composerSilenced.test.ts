/** Rows the desktop composer silences (S-198) read as silenced, in one wording for every host. */
import { describe, expect, it } from 'vitest';

import type { SceneCatalog, SceneId, TrackId } from '@signalsandsorcery/arranger-contract';

import { COMPOSER_SILENCED_REASON, composerSilencedRows } from '../editor/composerSilenced';

const track = (id: string, composerSilenced?: 'muted' | 'solo' | 'bus' | null) => ({ id: id as TrackId, homeSceneId: 'a' as SceneId, composerSilenced });

describe('composerSilencedRows', () => {
  it('muted / solo / bus → the reason; audible rows (absent, null) → nothing; none at all → undefined', () => {
    const catalog: SceneCatalog = { scenes: [], tracks: [track('kick', 'muted'), track('bass', 'solo'), track('pad', 'bus'), track('lead', null), track('perc')] };
    expect(composerSilencedRows(catalog)).toEqual({ kick: 'muted in Compose', bass: 'silent in Compose (solo)', pad: 'silent in Compose (its bus is muted)' });
    expect(composerSilencedRows({ scenes: [], tracks: [track('lead')] })).toBeUndefined();
    expect(Object.keys(COMPOSER_SILENCED_REASON)).toEqual(['muted', 'solo', 'bus']);
  });
});
