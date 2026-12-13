/** The desktop-arrangement page's pure helpers: the catalog it edits over, and what its player plays. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { applyOps, orderedInstances, type ArrangementContract, type InstanceId, type Op, type SceneCatalog } from '@signalsandsorcery/arranger-contract';

import { resolveCatalog } from '../desktopCatalog';
import { instanceLoop, loopedTime } from '../loopRegion';
import { lineageStatus, playbackBadge } from '../playback';
import { arrangementUrl, publicShareUrl, sharedMixFailure } from '../shareLink';
import { syncCopy } from '../syncCopy';

const fixture = <T,>(rel: string): T =>
  JSON.parse(readFileSync(resolve(__dirname, '../../../../contract/fixtures', rel), 'utf8')) as T;

describe('resolveCatalog', () => {
  it("prefers the gateway's catalog", () => {
    const gateway: SceneCatalog = { scenes: [], tracks: [] };
    expect(resolveCatalog({ gateway })).toEqual({ catalog: gateway, complete: true });
  });

  it("derives scenes (with each scene's meter) and the playing tracks from a desktop contract", () => {
    const contract = fixture<ArrangementContract>('literal/mixed-meters/contract.json');
    const { catalog, complete } = resolveCatalog({
      contract,
      scenes: [
        { scene_id: 'sc_a', name: 'verse', key: null, bars: 4, letter: 'A' },
        { scene_id: 'sc_b', name: 'chorus', key: null, bars: 8, letter: 'B' },
        { scene_id: 'sc_c', name: 'bridge', key: null, bars: 4, letter: 'C' },
      ],
    });
    expect(complete).toBe(false);
    expect(catalog.scenes.map((s) => [s.id, s.loopBars, s.meter])).toEqual([
      ['sc_a', 4, '4/4'],
      ['sc_b', 8, '4/4'], // not placed: meter unknown → 4/4
      ['sc_c', 4, '3/4'],
    ]);
    expect(catalog.tracks.map((t) => [t.id, t.homeSceneId, t.stemRef])).toEqual([
      ['t_a_kick', 'sc_a', 't_a_kick'],
      ['t_a_bass', 'sc_a', 't_a_bass'],
      ['t_c_perc', 'sc_c', 't_c_perc'],
      ['t_c_bell', 'sc_c', 't_c_bell'],
    ]);
  });

  it('works without the project scene list (scenes in order of appearance)', () => {
    const contract = fixture<ArrangementContract>('literal/guest-run/contract.json');
    expect(resolveCatalog({ contract }).catalog.scenes.map((s) => [s.id, s.name, s.meter])).toEqual([
      ['sc_a', 'verse', '4/4'],
      ['sc_b', 'chorus', '4/4'],
      ['sc_c', 'bridge', '3/4'],
    ]);
  });
});

describe('playbackBadge', () => {
  it('names the desktop master (with its loudness) and the bus-FX-less preview plainly', () => {
    expect(playbackBadge({ playback: 'desktop_master', audio_url: 'u', master_report: { lufs_i: -14.04, true_peak: -1.02 } })).toEqual({
      kind: 'master',
      label: 'Desktop mix',
      detail: '-14.0 LUFS · -1.0 dBTP',
    });
    expect(playbackBadge({ playback: 'server_preview', audio_url: 'u' })).toMatchObject({ kind: 'preview', label: 'Preview (no bus FX)' });
  });

  it('says why there is nothing to play yet', () => {
    expect(playbackBadge({ playback: null, preview_status: 'pending' }).label).toBe('No audio yet');
    expect(playbackBadge({ playback: null, preview_status: 'rendering' }).label).toBe('Preview rendering…');
    expect(playbackBadge({ playback: null, preview_status: 'failed' }).label).toBe('Preview failed');
    expect(playbackBadge({ playback: null, preview_status: 'skipped' }).label).toBe('No preview for this checkpoint');
    expect(playbackBadge({ playback: 'desktop_master' }).kind).toBe('none'); // no url yet
  });
});

describe('syncCopy', () => {
  const base = { baseDraftId: 'abcdef1234567890', pending: [] as never[] };
  it('says synced / pending / offline / update required in one line', () => {
    expect(syncCopy({ ...base, status: 'synced' })).toEqual({ tone: 'ok', text: 'Synced · #abcdef12' });
    expect(syncCopy({ ...base, status: 'pending', pending: [{}, {}] as never[] }).text).toBe('2 changes not synced yet…');
    expect(syncCopy({ ...base, status: 'offline', pending: [{}] as never[] })).toEqual({ tone: 'warn', text: 'Offline — 1 change queued' });
    expect(syncCopy({ ...base, status: 'update_required' }).tone).toBe('error');
    expect(syncCopy(null).text).toBe('Loading the arrangement…');
    expect(syncCopy({ ...base, status: 'synced' }, { versionMismatch: true }).tone).toBe('error');
  });
});

describe('share links', () => {
  it('builds the public link and the signed-in deep link under the app base', () => {
    expect(publicShareUrl('https://x.test', '/arranger/', 'tok en')).toBe('https://x.test/arranger/s/tok%20en');
    expect(arrangementUrl('https://x.test', '/', 'p1', 'a1')).toBe('https://x.test/p/p1/a/a1');
  });

  it("tells a visitor why a link doesn't play: only a 404 means the owner turned it off", () => {
    expect(sharedMixFailure({ status: 404 })).toEqual({ kind: 'gone', text: expect.stringMatching(/turned off by its owner/) });
    expect(sharedMixFailure({ status: 429 })).toEqual({ kind: 'retry', text: expect.stringMatching(/a lot of plays/) });
    expect(sharedMixFailure({ status: 503 }).kind).toBe('retry');
    expect(sharedMixFailure(new TypeError('Failed to fetch')).kind).toBe('retry');
    expect(sharedMixFailure(null).kind).toBe('gone'); // loaded, but nothing came back
  });
});

describe('lineageStatus', () => {
  it('names what plays and how many proposals wait', () => {
    expect(lineageStatus({ master_source: 'desktop', preview_status: 'skipped', head_created_at: null, proposals: [] })).toBe('desktop mix');
    expect(lineageStatus({ master_source: null, preview_status: 'ready', head_created_at: null, proposals: [{} as never, {} as never] })).toBe(
      'preview (no bus FX) · 2 proposals'
    );
    expect(lineageStatus({ master_source: null, preview_status: 'pending', head_created_at: null })).toBe('no audio yet');
  });
});

describe('loop this instance', () => {
  it("an instance's span in seconds, and playback wrapping inside it", () => {
    const catalog = fixture<SceneCatalog>('literal/catalog.json');
    const ops = fixture<Op[]>('literal/paint/ops.json');
    const doc = applyOps(null, ops).doc!;
    const [, second] = orderedInstances(doc);
    // paint: verse 8 bars (32 beats), then the chorus: 8 bars of 4/4 at 120 BPM = 16 s from 16 s.
    expect(instanceLoop(doc, catalog, 120, second.id)).toEqual({ instanceId: second.id, startSec: 16, endSec: 32 });
    expect(instanceLoop(doc, catalog, 120, 'gone' as InstanceId)).toBeNull();
    const loop = { startSec: 16, endSec: 32 };
    expect([loopedTime(20, loop), loopedTime(32, loop), loopedTime(3, loop), loopedTime(40, null)]).toEqual([20, 16, 16, 40]);
  });
});
