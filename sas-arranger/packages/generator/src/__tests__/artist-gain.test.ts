/**
 * Artist mix carryover (brain-0.13.0): stems carrying `artist_gain_db` use it
 * as the starting mix VERBATIM — it replaces the role-LUFS auto-mix trim.
 * The desktop computed it as the exact offset reproducing the artist's local
 * mix from the bit-honest stem (−clip-safety trim + fader dB + bus dB).
 * Stems without the field keep the legacy role-LUFS behavior, so mixed
 * bundles (old desktop, new brain) degrade gracefully per stem.
 */
import { describe, expect, it } from 'vitest';

import type { BundleManifest, ManifestStem } from '../manifest';
import { computeStemGains } from '../generate';

const sha = (name: string): string =>
  `${'0'.repeat(54)}${name.padEnd(10, 'x').slice(0, 10)}`;

function manifest(stems: ManifestStem[]): BundleManifest {
  return {
    manifest_version: 'bundle/0',
    project: { title: 'T', bpm: 120, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a',
        name: 'A',
        position: 0,
        bars: 8,
        time_signature: '4/4',
        stems,
      },
    ],
    performance_stack: [{ position: 0, scene_id: 'sc_a', repeat_count: 1 }],
  } as BundleManifest;
}

describe('computeStemGains — artist mix carryover', () => {
  it('uses artist_gain_db verbatim when present (replaces role-LUFS auto-mix)', () => {
    const gains = computeStemGains(
      manifest([
        {
          content_hash: sha('kick'),
          track_id: 't_kick',
          role: 'kicks',
          lufs_i: -20, // role-LUFS would trim this; artist gain must win
          artist_gain_db: -8.25,
        },
      ])
    );
    expect(gains['s_sc_a_0']).toBe(-8.25);
  });

  it('is NOT clamped to the auto-mix [-12, +6] window (the artist mix is exact)', () => {
    const gains = computeStemGains(
      manifest([
        {
          content_hash: sha('pad'),
          track_id: 't_pad',
          role: 'pads',
          lufs_i: -14,
          artist_gain_db: -18.5, // artist parked it way down — respect it
        },
      ])
    );
    expect(gains['s_sc_a_0']).toBe(-18.5);
  });

  it('falls back to role-LUFS auto-mix when the field is absent (legacy bundles)', () => {
    const gains = computeStemGains(
      manifest([
        { content_hash: sha('kick'), track_id: 't_kick', role: 'kicks', lufs_i: -12 },
      ])
    );
    // Legacy behavior preserved bit-for-bit: clamp(target − lufs_i, −12, +6).
    expect(gains['s_sc_a_0']).not.toBe(0);
  });

  it('mixed bundles degrade per stem: artist stems exact, legacy stems auto-mixed', () => {
    const gains = computeStemGains(
      manifest([
        {
          content_hash: sha('kick'),
          track_id: 't_kick',
          role: 'kicks',
          lufs_i: -12,
          artist_gain_db: 2.5,
        },
        { content_hash: sha('bass'), track_id: 't_bass', role: 'bass', lufs_i: -12 },
      ])
    );
    expect(gains['s_sc_a_0']).toBe(2.5);
    expect(typeof gains['s_sc_a_1']).toBe('number');
  });

  it('asset stems (hit/riser/shot) honor artist gain too, else pin to 0', () => {
    const gains = computeStemGains(
      manifest([
        {
          content_hash: sha('hit'),
          track_id: 't_hit',
          role: null,
          asset_kind: 'hit',
          artist_gain_db: -6,
        },
        { content_hash: sha('riser'), track_id: 't_riser', role: null, asset_kind: 'riser' },
      ])
    );
    expect(gains['s_sc_a_0']).toBe(-6);
    expect(gains['s_sc_a_1']).toBe(0);
  });
});
