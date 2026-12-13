/**
 * RHYTHM ANCHORS split in formatConcurrentTracks (2026-08-10).
 *
 * THE BUG THIS GUARDS: groove-leader auto-pinning (generation-context-service)
 * pins the scene's kick for every generation with no explicit pins. Under the
 * old single header, that handed EVERY panel — including bass — the
 * instruction "avoid doubling their onsets" about the kick. Combined with the
 * bass panel's own low-end-space bullet, generated basslines came out
 * uniformly displaced off the kick grid (observed 2026-08-09/10: 12-note
 * lines sitting at exactly +0.5 from every kick onset, zero notes on a beat).
 *
 * Kick/sub-family pins now render under RHYTHM ANCHORS with a LOCK-TO
 * instruction; everything else keeps the counterpoint header. Both copies of
 * the formatter (SDK + app) are exercised — the parity suite pins them
 * byte-identical, this one pins the behavior.
 */

import { formatConcurrentTracks as appFormat } from '../format-concurrent-tracks';
import { formatConcurrentTracks as sdkFormat } from '../../../../../sas-plugin-sdk/src/utils/format-concurrent-tracks';

import type {
  PluginConcurrentTrackInfo,
  PluginGenerationContext,
} from '../../types/plugin-sdk.types';

const ANCHOR_HEADER = 'RHYTHM ANCHORS (lock to these';
const COUNTERPOINT_HEADER = 'REFERENCE TRACKS (write in counterpoint against these';
const ANTI_DOUBLING = 'avoid doubling their onsets';

function trackInfo(
  role: string,
  opts: { pinned?: boolean; name?: string } = {},
): PluginConcurrentTrackInfo {
  return {
    trackId: `eng-${role}`,
    dbId: `db-${role}`,
    name: opts.name ?? role,
    role,
    presetCategory: null,
    originalNoteCount: 1,
    ...(opts.pinned ? { pinned: true as const } : {}),
    notesByChord: [
      {
        chord: 'Am',
        chordRangeQn: [0, 4],
        notes: [{ pitch: 36, startBeat: 0, durationBeats: 1, velocity: 120, channel: 0 }],
      },
    ],
  };
}

function ctx(tracks: PluginConcurrentTrackInfo[]): PluginGenerationContext {
  return {
    chordProgression: {
      key: { tonic: 'A', mode: 'minor' },
      chordsWithTiming: [{ symbol: 'Am', startQn: 0, endQn: 4 }],
      genre: 'house',
    },
    concurrentTracks: tracks,
  };
}

// Both copies must behave identically — run every case through each.
const FORMATTERS: ReadonlyArray<[string, (c: PluginGenerationContext) => string]> = [
  ['app', appFormat],
  ['sdk', sdkFormat],
];

describe.each(FORMATTERS)('formatConcurrentTracks (%s copy) — rhythm anchors', (_name, format) => {
  it('renders a pinned kick under RHYTHM ANCHORS, never the counterpoint header', () => {
    const text = format(ctx([trackInfo('kicks', { pinned: true })]));
    expect(text).toContain(ANCHOR_HEADER);
    expect(text).not.toContain(COUNTERPOINT_HEADER);
    // THE regression: the kick must never arrive with anti-doubling wording.
    expect(text).not.toContain(ANTI_DOUBLING);
  });

  it('tells the model to lock on, and warns against blanket displacement', () => {
    const text = format(ctx([trackInfo('kicks', { pinned: true })]));
    expect(text).toContain('land your hits ON their onsets');
    expect(text).toContain('sharing an onset with the rhythm section is the point');
    expect(text).toContain('a part that dodges every anchor hit reads as drift');
  });

  it.each(['kick', 'kicks', 'drums', '808s', '808 bass', 'bass', 'sub', 'KICKS', 'hat_kick'])(
    'treats role %p as a rhythm anchor',
    (role) => {
      expect(format(ctx([trackInfo(role, { pinned: true })]))).toContain(ANCHOR_HEADER);
    },
  );

  it.each(['strings', 'pads', 'lead', 'keys', 'arp', 'hat-closed', 'snares'])(
    'leaves role %p under the counterpoint header',
    (role) => {
      const text = format(ctx([trackInfo(role, { pinned: true })]));
      expect(text).toContain(COUNTERPOINT_HEADER);
      expect(text).not.toContain(ANCHOR_HEADER);
    },
  );

  it('splits a mixed pin set — anchors first, counterpoint after, each track in its own section', () => {
    const text = format(
      ctx([
        trackInfo('strings', { pinned: true, name: 'Cello' }),
        trackInfo('kicks', { pinned: true, name: 'Four Floor' }),
      ]),
    );
    const anchorIdx = text.indexOf(ANCHOR_HEADER);
    const counterIdx = text.indexOf(COUNTERPOINT_HEADER);
    const kickIdx = text.indexOf('name="Four Floor"');
    const celloIdx = text.indexOf('name="Cello"');

    expect(anchorIdx).toBeGreaterThanOrEqual(0);
    expect(counterIdx).toBeGreaterThan(anchorIdx);
    // Kick sits inside the anchors section (before the counterpoint header).
    expect(kickIdx).toBeGreaterThan(anchorIdx);
    expect(kickIdx).toBeLessThan(counterIdx);
    // Cello sits inside the counterpoint section.
    expect(celloIdx).toBeGreaterThan(counterIdx);
  });

  it('does not promote an UNPINNED kick — ambient stays ambient', () => {
    const text = format(ctx([trackInfo('kicks'), trackInfo('strings', { pinned: true })]));
    expect(text).not.toContain(ANCHOR_HEADER);
    expect(text).toContain(COUNTERPOINT_HEADER);
    expect(text).toContain('Concurrent tracks in scene (already generated):');
  });

  it('emits neither header when nothing is pinned', () => {
    const text = format(ctx([trackInfo('kicks'), trackInfo('bass')]));
    expect(text).not.toContain(ANCHOR_HEADER);
    expect(text).not.toContain('REFERENCE TRACKS');
  });
});
