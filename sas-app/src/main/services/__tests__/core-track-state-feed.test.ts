/** @jest-environment node */
import type { PluginTrackRuntimeState, TrackSoundNotice } from '../../../shared/types/plugin-sdk.types';
import { coreWaiting, type CoreAltRead } from '../core-alt-rotation';
import type { CoreProjectModel } from '../core-document';
import { META_REGISTRY } from '../core-meta';
import { CoreTrackStateFeed } from '../core-track-state-feed';

const PANEL = '@signalsandsorcery/synth-generator';
const track = (id: string, more: Record<string, unknown> = {}) =>
  ({ id, muted: false, soloed: false, levelDb: 0, pan: 0, meta: { [META_REGISTRY.track.owner]: PANEL }, ...more });
const inGroup = (id: string, altOrder: number, more: Record<string, unknown> = {}) => track(id, { altGroupId: 'g', altOrder, ...more });

type Row = ReturnType<typeof track>;
const turn = (current: number | null, rows: Row[]): CoreAltRead => ({
  ok: true,
  state: { sceneId: 's', groups: [{ groupId: 'g', units: [0, 1], current, pinned: false, held: null,
    members: rows.map((r) => ({ trackId: r.id, order: (r as unknown as { altOrder: number }).altOrder, eligible: !r.muted })) }] },
});

function rig(rows: Row[]) {
  const pushes: [string, PluginTrackRuntimeState][] = [];
  const at = { rows, read: turn(0, rows) as CoreAltRead, reads: 0, notice: null as TrackSoundNotice | null };
  const feed = new CoreTrackStateFeed({
    pluginId: PANEL,
    project: () => ({ decks: [{ id: 'loop-a', scenes: [{ id: 's', tracks: at.rows }] }] }) as unknown as CoreProjectModel,
    sceneId: () => 's',
    readAltGroups: async () => { at.reads += 1; return at.read; },
    soundNotice: () => at.notice,
    push: (id, state) => { pushes.push([id, state]); },
  });
  return { at, feed, pushes, take: () => pushes.splice(0) };
}

describe('what a panel is told about its tracks', () => {
  it('tells every change of its own tracks, whole, and nothing twice', async () => {
    const { at, feed, take } = rig([track('a', { pan: -0.5 }), track('other', { meta: { [META_REGISTRY.track.owner]: '@x/bass' } })]);
    await feed.refresh();
    expect(take()).toEqual([['a', { id: 'a', muted: false, solo: false, volume: 0.75, pan: -0.5 }]]);
    await feed.refresh();
    expect(take()).toEqual([]);
    at.rows = [track('a', { pan: -0.5, muted: true })];
    await feed.refresh();
    expect(take()).toEqual([['a', { id: 'a', muted: true, solo: false, volume: 0.75, pan: -0.5 }]]);
    expect(at.reads).toBe(0); // no group: the engine is not asked
  });

  it('says once why a track is silent, and once that it sounds again', async () => {
    const { at, feed, take } = rig([track('a')]);
    await feed.refresh();
    take();
    at.notice = { title: 'Plugin restarting', message: 'silent' };
    await feed.refresh();
    await feed.refresh();
    expect(take().map(([, s]) => s.soundNotice)).toEqual([at.notice]);
    at.notice = null;
    await feed.refresh();
    expect(take().map(([, s]) => 'soundNotice' in s)).toEqual([false]);
  });

  it('says who waits, at each turn, and leaves Mute alone', async () => {
    const rows = [inGroup('a', 0), inGroup('b', 1), inGroup('b2', 1)];
    const { at, feed, take } = rig(rows);
    await feed.refresh();
    expect(take().map(([id, s]) => [id, s.waiting, s.muted])).toEqual([['a', false, false], ['b', true, false], ['b2', true, false]]);
    at.read = turn(1, rows);
    await feed.refresh();
    expect(take().map(([id, s]) => [id, s.waiting, s.muted])).toEqual([['a', true, false], ['b', false, false], ['b2', false, false]]);
  });

  it('a push for volume or pan carries waiting too', async () => {
    const { at, feed, take } = rig([inGroup('a', 0), inGroup('b', 1)]);
    await feed.refresh();
    take();
    at.rows = [inGroup('a', 0), inGroup('b', 1, { pan: 0.25 })];
    await feed.refresh();
    expect(take()).toEqual([['b', { id: 'b', muted: false, solo: false, volume: 0.75, pan: 0.25, waiting: true }]]);
  });

  it('a track that left its group says nothing about waiting', async () => {
    const { at, feed, take } = rig([inGroup('a', 0), inGroup('b', 1)]);
    await feed.refresh();
    take();
    at.rows = [track('a'), track('b')];
    await feed.refresh();
    expect(take().map(([id, s]) => [id, 'waiting' in s])).toEqual([['a', false], ['b', false]]);
  });

  it('keeps the last known turns while the engine cannot answer', async () => {
    const { at, feed, take } = rig([inGroup('a', 0), inGroup('b', 1)]);
    await feed.refresh();
    take();
    at.read = { ok: false, error: 'no device' };
    await feed.refresh();
    expect(take()).toEqual([]);
  });

  it('a change during a pass is told by one more pass, and a stopped feed is silent', async () => {
    const rows = [inGroup('a', 0), inGroup('b', 1)];
    const { at, feed, take } = rig(rows);
    const first = feed.refresh();
    at.read = turn(1, rows);
    await Promise.all([first, feed.refresh()]);
    expect(take().at(-1)![1]).toMatchObject({ id: 'b', waiting: false });
    at.read = turn(0, rows);
    const last = feed.refresh();
    feed.stop();
    await last;
    expect(take()).toEqual([]);
  });

  it('with no turn at all, nobody waits', () => {
    const none = turn(null, [inGroup('a', 0, { muted: true }), inGroup('b', 1, { muted: true })]);
    if (none.ok) none.state.groups[0].units = [];
    expect([...coreWaiting(none).values()]).toEqual([false, false]);
  });
});
