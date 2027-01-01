/**
 * #585: the composer's "Other tracks" section. It lists the tracks no panel shows and acts on them through the
 * existing tools, only while the open document is still the one a row was read from (#297 / #367: stale replies and
 * delete confirmations must not cross a project switch, a reopen or a Save As, even when ids collide).
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, jest } from '@jest/globals';

jest.mock('@signalsandsorcery/plugin-sdk', () => ({
  VolumeSlider: ({ value, onChange }: { value: number; onChange: (v: number) => void }) => (
    <input data-testid="volume" type="range" value={value} onChange={(e) => onChange(Number(e.target.value))} />
  ),
}));

import { UnownedTracksSection, parseUnownedList, ownerLabel, type UnownedTracksApi } from '../UnownedTracksSection';
import type { UnownedTrack, UnownedTrackList } from '../../../shared/types/unowned-tracks';

/* eslint-disable @typescript-eslint/no-explicit-any */

function track(id: string, over: Partial<UnownedTrack> = {}): UnownedTrack {
  return {
    trackId: id, name: `Lane ${id}`, sceneId: 'scene-1', ownerPluginId: '@signalsandsorcery/synthv-generator',
    reason: 'not_installed', muted: false, soloed: false, volume: 0.75, volumeDb: 0, ...over,
  };
}

function reply(list: UnownedTrackList): unknown {
  return { success: true, result: { success: true, action: 'track_list_unowned', changes: { ...list, count: list.tracks.length } } };
}

/** A fake app: `state` is what track_list_unowned answers now; every call is recorded. */
function makeApi(state: { list: UnownedTrackList }): { api: UnownedTracksApi; calls: Array<[string, Record<string, unknown>]>; hold: { next: Promise<void> | null } } {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const hold: { next: Promise<void> | null } = { next: null };
  const api: UnownedTracksApi = {
    execute: async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      calls.push([method, params]);
      if (method === 'track_list_unowned') {
        const snapshot = { ...state.list, sceneId: (params.sceneId as string) ?? null };
        if (hold.next) {
          const h = hold.next;
          hold.next = null;
          await h;
        }
        return reply(snapshot);
      }
      return { success: true, result: { success: true } };
    },
  };
  return { api, calls, hold };
}

const A = (tracks: UnownedTrack[], epoch = 'aaaaaaaaaaaaaaaa'): UnownedTrackList => ({ projectId: 'core:/p/A.sasproject', openEpoch: epoch, sceneId: 'scene-1', tracks });
const B = (tracks: UnownedTrack[]): UnownedTrackList => ({ projectId: 'core:/p/B.sasproject', openEpoch: 'bbbbbbbbbbbbbbbb', sceneId: 'scene-1', tracks });

function mount(api: UnownedTracksApi, projectKey = 'A', sceneId: string | null = 'scene-1'): ReturnType<typeof render> {
  return render(<UnownedTracksSection api={api} activeSceneId={sceneId} projectKey={projectKey} isExpanded onToggle={() => undefined} />);
}

const mutations = (calls: Array<[string, Record<string, unknown>]>): Array<[string, Record<string, unknown>]> =>
  calls.filter(([m]) => m !== 'track_list_unowned');

describe('UnownedTracksSection (#585)', () => {
  it('parses a list reply, and labels the owner and why', () => {
    const parsed = parseUnownedList(reply(A([track('t1'), track('t2', { ownerPluginId: null, reason: 'no_owner' })])));
    expect(parsed?.tracks.map((t) => t.trackId)).toEqual(['t1', 't2']);
    expect(ownerLabel(track('x'))).toBe('synthv-generator · not installed');
    expect(ownerLabel(track('x', { ownerPluginId: null, reason: 'no_owner' }))).toBe('no panel');
    expect(ownerLabel(track('x', { ownerPluginId: '@signalsandsorcery/stems', reason: 'disabled' }))).toBe('stems · disabled');
    expect(parseUnownedList({ success: false })).toBeNull();
  });

  it('renders nothing when no track is unowned', async () => {
    const { api, calls } = makeApi({ list: A([]) });
    const { container } = mount(api);
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(container.querySelector('[data-testid="unowned-tracks-section"]')).toBeNull();
  });

  it('lists the lanes and mutes, solos and levels one through the standard tools, after a fresh same-scope read', async () => {
    const state = { list: A([track('t1'), track('t2')]) };
    const { api, calls } = makeApi(state);
    mount(api);
    await screen.findByTestId('unowned-track-t1');
    fireEvent.click(screen.getByTestId('unowned-mute-t1'));
    await waitFor(() => expect(mutations(calls)).toEqual([['dsl_track_mute', { trackId: 't1', mute: true }]]));
    fireEvent.click(screen.getByTestId('unowned-solo-t2'));
    await waitFor(() => expect(mutations(calls)[1]).toEqual(['dsl_track_solo', { trackId: 't2', solo: true }]));
    fireEvent.change(screen.getAllByTestId('volume')[0]!, { target: { value: '0.25' } });
    await waitFor(() => expect(mutations(calls)[2]).toEqual(['dsl_track_volume', { trackId: 't1', volume: 0.25 }]));
  });

  it('the volume slider takes the slider door when the app has one, so a drag is one Undo step', async () => {
    const { api, calls } = makeApi({ list: A([track('t1')]) });
    const ticks: Array<[string, number]> = [];
    mount({ ...api, setVolume: async (id: string, v: number): Promise<unknown> => ticks.push([id, v]) });
    await screen.findByTestId('unowned-track-t1');
    fireEvent.change(screen.getByTestId('volume'), { target: { value: '0.25' } });
    await waitFor(() => expect(ticks).toEqual([['t1', 0.25]]));
    expect(mutations(calls)).toEqual([]);
  });

  it('shows M/S from the list after a re-read (aria-pressed)', async () => {
    const state = { list: A([track('t1')]) };
    const { api } = makeApi(state);
    mount(api);
    await screen.findByTestId('unowned-track-t1');
    expect(screen.getByTestId('unowned-mute-t1').getAttribute('aria-pressed')).toBe('false');
    state.list = A([track('t1', { muted: true })]);
    fireEvent.click(screen.getByTestId('unowned-mute-t1'));
    await waitFor(() => expect(screen.getByTestId('unowned-mute-t1').getAttribute('aria-pressed')).toBe('true'));
  });

  it('delete is two clicks; the first sends nothing', async () => {
    const { api, calls } = makeApi({ list: A([track('t1')]) });
    mount(api);
    await screen.findByTestId('unowned-track-t1');
    fireEvent.click(screen.getByTestId('unowned-delete-t1'));
    expect(screen.getByTestId('unowned-delete-t1').textContent).toBe('Confirm');
    await act(async () => { await Promise.resolve(); });
    expect(mutations(calls)).toEqual([]);
    fireEvent.click(screen.getByTestId('unowned-delete-t1'));
    await waitFor(() => expect(mutations(calls)).toEqual([['dsl_track_delete', { trackId: 't1' }]]));
  });

  it('sends nothing when the document changed under the row (a Save As or reopen: a new epoch)', async () => {
    const state = { list: A([track('t1')]) };
    const { api, calls } = makeApi(state);
    mount(api);
    await screen.findByTestId('unowned-track-t1');
    state.list = A([track('t1')], 'cccccccccccccccc');
    fireEvent.click(screen.getByTestId('unowned-mute-t1'));
    await waitFor(() => expect(calls.filter(([m]) => m === 'track_list_unowned').length).toBeGreaterThanOrEqual(3));
    expect(mutations(calls)).toEqual([]);
  });

  it('sends nothing for a track that is gone by the time of the click (same document)', async () => {
    const state = { list: A([track('t1'), track('t2')]) };
    const { api, calls } = makeApi(state);
    mount(api);
    await screen.findByTestId('unowned-track-t1');
    state.list = A([track('t2')]);
    fireEvent.click(screen.getByTestId('unowned-mute-t1'));
    await waitFor(() => expect(screen.queryByTestId('unowned-track-t1')).toBeNull());
    expect(mutations(calls)).toEqual([]);
  });

  it('a project switch with colliding ids drops the pending confirmation: B needs its own first click', async () => {
    const state = { list: A([track('t1')]) };
    const { api, calls } = makeApi(state);
    const view = mount(api, 'A');
    await screen.findByTestId('unowned-track-t1');
    fireEvent.click(screen.getByTestId('unowned-delete-t1')); // A: first click
    state.list = B([track('t1')]); // B holds a track with the same id
    view.rerender(<UnownedTracksSection api={api} activeSceneId="scene-1" projectKey="B" isExpanded onToggle={() => undefined} />);
    await waitFor(() => expect(screen.getByTestId('unowned-delete-t1').textContent).toBe('Delete'));
    fireEvent.click(screen.getByTestId('unowned-delete-t1')); // B: a fresh first click
    await act(async () => { await Promise.resolve(); });
    expect(mutations(calls)).toEqual([]);
    expect(screen.getByTestId('unowned-delete-t1').textContent).toBe('Confirm');
  });

  it('drops a list reply that was in flight across a project switch', async () => {
    const state = { list: A([track('a-only')]) };
    const { api, hold } = makeApi(state);
    let release!: () => void;
    hold.next = new Promise<void>((r) => { release = r; });
    const view = mount(api, 'A'); // A's read is held
    state.list = B([track('b-only')]);
    view.rerender(<UnownedTracksSection api={api} activeSceneId="scene-1" projectKey="B" isExpanded onToggle={() => undefined} />);
    await screen.findByTestId('unowned-track-b-only');
    await act(async () => { release(); await Promise.resolve(); });
    // A's late reply (it read B's state here, but was asked for under A) must not replace B's list.
    expect(screen.queryByTestId('unowned-track-a-only')).toBeNull();
    expect(screen.getByTestId('unowned-track-b-only')).toBeTruthy();
  });

  it.each(['plugin:disabled', 'track:deleted'])('reads the list again on %s', async (type) => {
    const state = { list: A([]) };
    const { api } = makeApi(state);
    let tell: (event: { type: string }) => void = () => undefined;
    mount({ ...api, onDomainEvent: (cb) => { tell = cb; return () => undefined; } });
    await act(async () => { await Promise.resolve(); });
    state.list = A([track('lost')]);
    act(() => tell({ type }));
    expect(await screen.findByTestId('unowned-track-lost')).toBeTruthy();
  });
});
