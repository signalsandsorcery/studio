import { describe, it, expect } from '@jest/globals';
import {
  selectTracksWithinBudget,
  selectGrooveLeaders,
  isGrooveLeaderPinEnabled,
  isDrumTrack,
  AUTO_PIN_MAX_NOTES_PER_TRACK,
  type BudgetTrackInput,
} from '../generation-context-priority';

const t = (
  trackId: string,
  role: string | null,
  noteCount: number,
  pluginId: string | null = null,
): BudgetTrackInput => ({ trackId, role, pluginId, noteCount });

const ids = (arr: BudgetTrackInput[]): string[] => arr.map(x => x.trackId);

describe('isDrumTrack', () => {
  it('classifies by generator provenance first (drum-generator → drum)', () => {
    // Even a "bass" role on the drum generator is a drum layer.
    expect(isDrumTrack(t('a', 'bass', 10, '@signalsandsorcery/drum-generator'))).toBe(true);
  });

  it('treats synth/instrument generators as pitched even with a drummy role', () => {
    expect(isDrumTrack(t('a', 'hats', 10, '@signalsandsorcery/synth-generator'))).toBe(false);
    expect(isDrumTrack(t('a', 'kicks', 10, '@signalsandsorcery/instrument-generator'))).toBe(false);
  });

  it('falls back to the role when provenance is unknown', () => {
    expect(isDrumTrack(t('a', 'hats', 10, null))).toBe(true);
    expect(isDrumTrack(t('a', 'perc', 10, null))).toBe(true);
    expect(isDrumTrack(t('a', 'lead', 10, null))).toBe(false);
    expect(isDrumTrack(t('a', 'bass', 10, null))).toBe(false);
  });
});

describe('selectTracksWithinBudget — whole-track dropping', () => {
  it('includes everything (none dropped) when the budget is ample', () => {
    const tracks = [t('bass', 'bass', 90), t('hats', 'hats', 256), t('lead', 'lead', 180)];
    const { included, dropped } = selectTracksWithinBudget(tracks, 10_000);
    expect(dropped).toHaveLength(0);
    expect(ids(included).sort()).toEqual(['bass', 'hats', 'lead']);
  });

  it('drops a track WHOLE rather than slicing it (no partial inclusion)', () => {
    // Two 200-note tracks, budget 250: the first fits whole, the second can't
    // fit whole, so it is dropped ENTIRELY — never trimmed to 50 notes.
    const tracks = [t('a', 'bass', 200), t('b', 'lead', 200)];
    const { included, dropped } = selectTracksWithinBudget(tracks, 250);
    expect(ids(included)).toEqual(['a']);
    expect(ids(dropped)).toEqual(['b']);
  });

  it('drops a single track larger than the entire budget', () => {
    const { included, dropped } = selectTracksWithinBudget([t('huge', 'pads', 5000)], 1000);
    expect(included).toHaveLength(0);
    expect(ids(dropped)).toEqual(['huge']);
  });

  it('keeps trying lower-priority tracks after one does not fit', () => {
    // bass(90) fits; pads(950) does not; lead(80) still slips in afterward.
    const tracks = [t('bass', 'bass', 90), t('pads', 'pads', 950), t('lead', 'lead', 80)];
    const { included, dropped } = selectTracksWithinBudget(tracks, 1000);
    expect(ids(included)).toEqual(['bass', 'lead']);
    expect(ids(dropped)).toEqual(['pads']);
  });
});

describe('selectTracksWithinBudget — priority + interleave', () => {
  it('puts the bass anchor first among pitched and the kick anchor first among drums', () => {
    const tracks = [
      t('lead', 'lead', 10),
      t('hats', 'hats', 10),
      t('bass', 'bass', 10),
      t('kicks', 'kicks', 10),
    ];
    const { included } = selectTracksWithinBudget(tracks, 10_000);
    // interleave 2 pitched : 1 drum → bass, lead, kicks, hats
    expect(ids(included)).toEqual(['bass', 'lead', 'kicks', 'hats']);
  });

  it('interleaves 2 pitched : 1 drum', () => {
    const tracks = [
      t('p1', 'bass', 10), t('p2', 'chords', 10), t('p3', 'pads', 10), t('p4', 'lead', 10),
      t('d1', 'kicks', 10), t('d2', 'snares', 10),
    ];
    const { included } = selectTracksWithinBudget(tracks, 10_000);
    expect(ids(included)).toEqual(['p1', 'p2', 'd1', 'p3', 'p4', 'd2']);
  });

  it('drains the remaining family when one runs out', () => {
    // Only pitched present → no drum interruptions.
    const tracks = [t('p1', 'bass', 10), t('p2', 'chords', 10), t('p3', 'lead', 10)];
    const { included } = selectTracksWithinBudget(tracks, 10_000);
    expect(ids(included)).toEqual(['p1', 'p2', 'p3']);
  });

  it('matches the approved 20-track-style scenario (4 pitched + 2 drums survive)', () => {
    const tracks = [
      t('bass', 'bass', 90),
      t('chords', 'chords', 240),
      t('pads', 'pads', 240),
      t('lead', 'lead', 180),
      t('keys', 'keys', 210),
      t('arp', 'arp', 240),
      t('kicks', 'kicks', 64),
      t('snares', 'snares', 96),
      t('hats', 'hats', 256),
      t('perc', 'perc', 160),
    ];
    const { included, dropped } = selectTracksWithinBudget(tracks, 1000);
    // pitched-weighted interleave, whole tracks only, budget 1000:
    expect(ids(included)).toEqual(['bass', 'chords', 'kicks', 'pads', 'lead', 'snares']);
    expect(ids(dropped).sort()).toEqual(['arp', 'hats', 'keys', 'perc']);
    const keptNotes = included.reduce((s, x) => s + x.noteCount, 0);
    expect(keptNotes).toBeLessThanOrEqual(1000);
  });

  it('prefers pitched over drums when budget is very tight', () => {
    // Budget only fits ~1 track: the bass (pitched anchor) wins over the kick.
    const tracks = [t('bass', 'bass', 90), t('kicks', 'kicks', 90)];
    const { included } = selectTracksWithinBudget(tracks, 100);
    expect(ids(included)).toEqual(['bass']);
  });
});

describe('selectGrooveLeaders', () => {
  type LeaderInput = BudgetTrackInput & { dbId?: string };
  const tl = (
    trackId: string,
    role: string | null,
    noteCount: number,
    pluginId: string | null = null,
    dbId: string | undefined = `db-${trackId}`,
  ): LeaderInput => ({ trackId, role, pluginId, noteCount, dbId });

  it('picks the kick anchor first, then the bass anchor', () => {
    const leaders = selectGrooveLeaders([
      tl('pads', 'pads', 40),
      tl('bass', 'bass', 60),
      tl('kick', 'kicks', 50),
    ]);
    expect(leaders).toEqual(['db-kick', 'db-bass']);
  });

  it('disambiguates 808s by provenance: drum plugin → kick-family, bass plugin → bass-family', () => {
    const drum808 = tl('d808', '808s', 30, '@signalsandsorcery/drum-generator');
    const bass808 = tl('b808', '808s', 40, '@signalsandsorcery/bass-generator');
    expect(selectGrooveLeaders([drum808, bass808])).toEqual(['db-d808', 'db-b808']);
    // Alone, each lands in exactly one family slot.
    expect(selectGrooveLeaders([drum808])).toEqual(['db-d808']);
    expect(selectGrooveLeaders([bass808])).toEqual(['db-b808']);
  });

  it('within a family: highest noteCount wins, tie keeps scene order', () => {
    expect(
      selectGrooveLeaders([tl('k1', 'kicks', 20), tl('k2', 'kicks', 80)]),
    ).toEqual(['db-k2']);
    expect(
      selectGrooveLeaders([tl('k1', 'kicks', 50), tl('k2', 'kicks', 50)]),
    ).toEqual(['db-k1']);
  });

  it('returns [] when neither family is present', () => {
    expect(selectGrooveLeaders([tl('pads', 'pads', 40), tl('lead', 'lead', 30)])).toEqual([]);
  });

  it('skips empty, oversized, and dbId-less candidates', () => {
    expect(selectGrooveLeaders([tl('kick', 'kicks', 0)])).toEqual([]);
    expect(
      selectGrooveLeaders([tl('kick', 'kicks', AUTO_PIN_MAX_NOTES_PER_TRACK + 1)]),
    ).toEqual([]);
    expect(selectGrooveLeaders([{ ...tl('kick', 'kicks', 50), dbId: undefined }])).toEqual([]);
    // The oversized kick is skipped but a smaller sibling still qualifies.
    expect(
      selectGrooveLeaders([tl('big', 'kicks', 401), tl('small', 'kicks', 30)]),
    ).toEqual(['db-small']);
  });

  it('kill switch: isGrooveLeaderPinEnabled honors SAS_GROOVE_LEADER_PIN=0', () => {
    expect(isGrooveLeaderPinEnabled()).toBe(true);
    process.env.SAS_GROOVE_LEADER_PIN = '0';
    try {
      expect(isGrooveLeaderPinEnabled()).toBe(false);
    } finally {
      delete process.env.SAS_GROOVE_LEADER_PIN;
    }
  });
});
