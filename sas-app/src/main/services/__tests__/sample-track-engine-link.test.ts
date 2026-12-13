/**
 * S-019 (2026-09-26): loop tracks lost their FX / volume / pan on every
 * project reload. The .sasproj brought the loop's engine track back (stamped
 * sasTrackId = sample_tracks row id, FX chain intact), but the app either
 * deleted it in the synth full reload or created a bare duplicate beside it —
 * including when a busy engine made `track.list` time out.
 *
 * These pin the linking rules in sample-track-engine-link.ts:
 *   - link by sasTrackId, never by name;
 *   - a failed list is "unavailable", never "absent" (no recreate on a guess);
 *   - duplicates resolve to the track carrying the user's FX;
 *   - the destructive-reload plan keeps one track per THIS project's loop row.
 */

import { describe, it, expect, jest } from '@jest/globals';
import type { BridgeResult, PluginInfo, TrackInfo } from '../../../audio-engine/bridge-interface';
import {
  findLiveSampleEngineTrack,
  pickSampleTrackKeeper,
  planLoopTrackPreservation,
  userFxCount,
  type SampleLinkEngine,
} from '../sample-track-engine-link';

const ROW = 'e24a89fc-4ef7-457b-baba-50df9eb4d12c';
const OTHER_ROW = '11111111-2222-3333-4444-555555555555';

function track(id: string, sasTrackId?: string, name = 'EXB_90_Sensory_Minimal_Flow'): TrackInfo {
  return { id, index: 0, name, muted: false, solo: false, volume: 0.75, pan: 0, sasTrackId } as TrackInfo;
}

const VOLUME: PluginInfo = { index: 1, name: 'Volume & Pan Plugin', type: 'internal', pluginId: 'v', enabled: true, hasState: false };
const METER: PluginInfo = { index: 2, name: 'Level Meter', type: 'internal', pluginId: 'm', enabled: true, hasState: false };
const NOVA: PluginInfo = { index: 0, name: 'TDR Nova', type: 'vst3', pluginId: '4501', enabled: true, hasState: true };

function engineWith(
  tracks: TrackInfo[] | 'fail' | 'throw',
  chains: Record<string, PluginInfo[] | 'fail'> = {},
): SampleLinkEngine & { getTrackList: jest.Mock; getPluginList: jest.Mock } {
  const getTrackList = jest.fn(async (): Promise<BridgeResult<TrackInfo[]>> => {
    if (tracks === 'throw') throw new Error('socket closed');
    if (tracks === 'fail') return { ok: false, error: 'Request timeout: track.list' };
    return { ok: true, data: tracks };
  });
  const getPluginList = jest.fn(async (trackId: string): Promise<BridgeResult<PluginInfo[]>> => {
    const chain = chains[trackId];
    if (chain === 'fail') return { ok: false, error: 'Request timeout: plugin.list' };
    return { ok: true, data: chain ?? [VOLUME, METER] };
  });
  return { getTrackList, getPluginList } as never;
}

describe('findLiveSampleEngineTrack', () => {
  it('links to the restored engine track by sasTrackId even with NO stored id (project open NULLs it)', async () => {
    const engine = engineWith([track('1954-child'), track('6487', ROW)]);
    const live = await findLiveSampleEngineTrack(engine, ROW, null);
    expect(live).toEqual({ status: 'found', engineTrackId: '6487', duplicates: [] });
  });

  it('follows the sasTrackId over a stale stored id', async () => {
    const engine = engineWith([track('6487', ROW)]);
    const live = await findLiveSampleEngineTrack(engine, ROW, '5799');
    expect(live).toEqual({ status: 'found', engineTrackId: '6487', duplicates: [] });
  });

  it('a FAILED track list is unavailable — never absent (the pre-fix loader recreated here)', async () => {
    await expect(findLiveSampleEngineTrack(engineWith('fail'), ROW, '6487')).resolves.toEqual({
      status: 'unavailable',
      error: 'Request timeout: track.list',
    });
    const thrown = await findLiveSampleEngineTrack(engineWith('throw'), ROW, null);
    expect(thrown.status).toBe('unavailable');
  });

  it('is absent only when the engine really has no track for the row', async () => {
    const live = await findLiveSampleEngineTrack(engineWith([track('10', OTHER_ROW)]), ROW, null);
    expect(live).toEqual({ status: 'absent' });
  });

  it('never matches by display name', async () => {
    const sameName = track('77', undefined, 'EXB_90_Sensory_Minimal_Flow');
    const live = await findLiveSampleEngineTrack(engineWith([sameName]), ROW, null);
    expect(live).toEqual({ status: 'absent' });
  });

  it('keeps a live, UNSTAMPED stored id (legacy pre-sasTrackId track, same session)', async () => {
    const live = await findLiveSampleEngineTrack(engineWith([track('42')]), ROW, '42');
    expect(live).toEqual({ status: 'found', engineTrackId: '42', duplicates: [] });
  });

  it('rejects a stored id whose live track is stamped for ANOTHER row (reused itemID)', async () => {
    const live = await findLiveSampleEngineTrack(engineWith([track('42', OTHER_ROW)]), ROW, '42');
    expect(live).toEqual({ status: 'absent' });
  });

  it('uses a pre-fetched list without calling the engine for it', async () => {
    const engine = engineWith('fail');
    const live = await findLiveSampleEngineTrack(engine, ROW, null, [track('6487', ROW)]);
    expect(live.status).toBe('found');
    expect(engine.getTrackList).not.toHaveBeenCalled();
  });

  it('with duplicates, keeps the track carrying the user FX and names the bare copies', async () => {
    // 12:44:45 yapyap: the loader's bare 5799 beside the restored 5697 (TDR Nova).
    const engine = engineWith([track('5799', ROW), track('5697', ROW)], {
      '5799': [VOLUME, METER],
      '5697': [NOVA, METER, VOLUME],
    });
    const live = await findLiveSampleEngineTrack(engine, ROW, '5799');
    expect(live).toEqual({ status: 'found', engineTrackId: '5697', duplicates: ['5799'] });
  });

  it('names NO duplicates when a chain cannot be read (nothing is deleted on a guess)', async () => {
    const engine = engineWith([track('5799', ROW), track('5697', ROW)], { '5697': 'fail' });
    const live = await findLiveSampleEngineTrack(engine, ROW, '5697');
    expect(live).toEqual({ status: 'found', engineTrackId: '5697', duplicates: [] });
  });
});

describe('pickSampleTrackKeeper / userFxCount', () => {
  it('counts only non-internal plugins as user FX', () => {
    expect(userFxCount([VOLUME, METER])).toBe(0);
    expect(userFxCount([NOVA, METER, VOLUME])).toBe(1);
  });

  it('breaks an FX-count tie toward the preferred (stored) id, then engine order', () => {
    const counts = new Map([['a', 1], ['b', 1]]);
    expect(pickSampleTrackKeeper(['a', 'b'], counts, 'b')).toBe('b');
    expect(pickSampleTrackKeeper(['a', 'b'], counts, null)).toBe('a');
    expect(pickSampleTrackKeeper(['a', 'b'], new Map([['a', 0], ['b', 2]]), 'a')).toBe('b');
  });
});

describe('planLoopTrackPreservation (synth full-reload clear)', () => {
  it("preserves this project's loop tracks by sasTrackId, drops named duplicates, ignores everything else", async () => {
    const tracks = [
      track('1957', 'midi-row-uuid', 'drum-1783097434100'),
      track('5799', ROW),
      track('5697', ROW),
      track('9000', OTHER_ROW), // another project's loop row id
      track('9001', undefined, 'EXB_90_Sensory_Minimal_Flow'), // same NAME, no stamp
    ];
    const engine = engineWith(tracks, { '5697': [NOVA, METER, VOLUME] });
    const plan = await planLoopTrackPreservation(engine, tracks, new Set([ROW]));
    expect([...plan.keepers]).toEqual([[ROW, '5697']]);
    expect([...plan.preserved]).toEqual(['5697']);
    expect([...plan.duplicates]).toEqual(['5799']);
  });

  it('preserves every same-row track when their chains cannot be ranked', async () => {
    const tracks = [track('5799', ROW), track('5697', ROW)];
    const engine = engineWith(tracks, { '5799': 'fail' });
    const plan = await planLoopTrackPreservation(engine, tracks, new Set([ROW]));
    expect(plan.duplicates.size).toBe(0);
    expect([...plan.preserved].sort()).toEqual(['5697', '5799']);
  });

  it('keeps nothing when the project has no loop rows', async () => {
    const tracks = [track('6487', ROW)];
    const plan = await planLoopTrackPreservation(engineWith(tracks), tracks, new Set());
    expect(plan.preserved.size).toBe(0);
    expect(plan.keepers.size).toBe(0);
  });
});
