/**
 * usePanelBus hook (docs/panel-bus.md §11): feature gate, scene-change
 * reload with stale-scene guard, lazy FX-list load on picker open, and the
 * mutate→reload convergence loop.
 */

import React from 'react';
import { render, act, waitFor } from '@testing-library/react';
import { usePanelBus, type UsePanelBusResult } from '../../../../../sas-plugin-sdk/src/hooks/usePanelBus';
import { PanelMasterStrip } from '../../../../../sas-plugin-sdk/src/components/PanelMasterStrip';
import type { PanelBusState, PluginHost } from '../../../../../sas-plugin-sdk/src/types/plugin-sdk.types';

function busState(over: Partial<PanelBusState> = {}): PanelBusState {
  return { engaged: true, volume: -3, muted: false, soloed: false, fx: [], ...over };
}

let latest: UsePanelBusResult;
function Probe({ host, sceneId }: { host: PluginHost; sceneId: string | null }): React.ReactElement {
  latest = usePanelBus(host, sceneId);
  return <div />;
}

function makeHost(overrides: Partial<Record<string, unknown>> = {}): PluginHost {
  return {
    getPanelBusState: jest.fn(async () => busState()),
    getAvailableFx: jest.fn(async () => [
      { pluginId: 'comp-id', name: 'GlueComp', manufacturer: 'T', type: 'vst3', category: 'Effect' },
    ]),
    setPanelBusVolume: jest.fn(async () => undefined),
    setPanelBusMute: jest.fn(async () => undefined),
    ...overrides,
  } as unknown as PluginHost;
}

describe('usePanelBus', () => {
  it('is unsupported (and inert) on hosts without the bus surface', async () => {
    const host = { } as unknown as PluginHost; // pre-2.36 host: no methods at all
    render(<Probe host={host} sceneId="scene-1" />);
    expect(latest.supported).toBe(false);
    expect(latest.bus).toBeNull();
  });

  it('loads state for the active scene and reloads on scene change', async () => {
    const getPanelBusState = jest.fn(async (sceneId: string) =>
      busState({ volume: sceneId === 'scene-1' ? -1 : -9 })
    );
    const host = makeHost({ getPanelBusState });

    const { rerender } = render(<Probe host={host} sceneId="scene-1" />);
    await waitFor(() => expect(latest.bus?.volume).toBe(-1));

    rerender(<Probe host={host} sceneId="scene-2" />);
    await waitFor(() => expect(latest.bus?.volume).toBe(-9));
    expect(getPanelBusState).toHaveBeenCalledWith('scene-2');
  });

  it('lazy-loads the FX list only when the picker opens', async () => {
    const host = makeHost();
    render(<Probe host={host} sceneId="scene-1" />);
    await waitFor(() => expect(latest.bus).not.toBeNull());
    expect(host.getAvailableFx).not.toHaveBeenCalled();

    act(() => latest.setFxPickerOpen(true));
    await waitFor(() => expect(latest.availableFx).toHaveLength(1));
    expect(host.getAvailableFx).toHaveBeenCalledTimes(1);

    // Re-open does not re-fetch (cached); refreshFx forces it. On a host
    // without rescanAvailableFx (pre-2.40), refreshFx falls back to getAvailableFx.
    act(() => latest.setFxPickerOpen(false));
    act(() => latest.setFxPickerOpen(true));
    await waitFor(() => expect(host.getAvailableFx).toHaveBeenCalledTimes(1));
    act(() => latest.refreshFx());
    await waitFor(() => expect(host.getAvailableFx).toHaveBeenCalledTimes(2));
  });

  it('an empty list, as during the first scan, is asked for again when the picker opens next', async () => {
    const glue = { pluginId: 'comp-id', name: 'GlueComp', manufacturer: 'T', type: 'vst3', category: 'Effect' };
    const scanned: unknown[] = [];
    const host = makeHost({ getAvailableFx: jest.fn(async () => [...scanned]) });
    render(<Probe host={host} sceneId="scene-1" />);
    await waitFor(() => expect(latest.bus).not.toBeNull());
    act(() => latest.setFxPickerOpen(true));
    await waitFor(() => expect(host.getAvailableFx).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(latest.fxLoading).toBe(false));
    scanned.push(glue);
    act(() => latest.setFxPickerOpen(false));
    act(() => latest.setFxPickerOpen(true));
    await waitFor(() => expect(latest.availableFx).toHaveLength(1));
  });

  it('refreshFx() prefers host.rescanAvailableFx (real re-scan) when available', async () => {
    const rescanAvailableFx = jest.fn(async () => [
      { pluginId: 'comp-id', name: 'GlueComp', manufacturer: 'T', type: 'vst3', category: 'Effect' },
      { pluginId: 'knock-id', name: 'KNOCK', manufacturer: 'Plugins That Knock', type: 'vst3', category: 'Effect' },
    ]);
    const host = makeHost({ rescanAvailableFx });
    render(<Probe host={host} sceneId="scene-1" />);
    await waitFor(() => expect(latest.bus).not.toBeNull());

    // First open reads the cached list (getAvailableFx), never a rescan.
    act(() => latest.setFxPickerOpen(true));
    await waitFor(() => expect(latest.availableFx).toHaveLength(1));
    expect(rescanAvailableFx).not.toHaveBeenCalled();

    // Refresh takes the real re-scan path, surfacing a newly found / recovered FX.
    act(() => latest.refreshFx());
    await waitFor(() => expect(latest.availableFx).toHaveLength(2));
    expect(rescanAvailableFx).toHaveBeenCalledTimes(1);
    expect(host.getAvailableFx).toHaveBeenCalledTimes(1); // only the initial cache read
    expect(latest.availableFx.map((f) => f.name)).toContain('KNOCK');
  });

  it('mutations call the host then re-read state (convergence loop)', async () => {
    const states = [busState({ volume: 0 }), busState({ volume: -6 })];
    const getPanelBusState = jest.fn(async () => states.shift() ?? busState({ volume: -6 }));
    const host = makeHost({ getPanelBusState });

    render(<Probe host={host} sceneId="scene-1" />);
    await waitFor(() => expect(latest.bus?.volume).toBe(0));

    act(() => latest.onVolumeChange(-6));
    await waitFor(() => expect(latest.bus?.volume).toBe(-6));
    expect(host.setPanelBusVolume).toHaveBeenCalledWith('scene-1', -6);
  });

  it('polls bus output levels only while engaged', async () => {
    const getPanelBusLevels = jest.fn(async () => ({ leftDb: -6, rightDb: -9, clipped: false }));
    const host = makeHost({ getPanelBusLevels });
    render(<Probe host={host} sceneId="scene-1" />);
    await waitFor(() => expect(latest.levels).toEqual({ leftDb: -6, rightDb: -9, clipped: false }));
    expect(getPanelBusLevels).toHaveBeenCalledWith('scene-1');
  });

  it('redraws nobody for a level that did not change', async () => {
    let draws = 0;
    const getPanelBusLevels = jest.fn(async () => ({ leftDb: -120, rightDb: -120, clipped: false }));
    const host = makeHost({ getPanelBusLevels });
    const Counting = (): null => { draws++; latest = usePanelBus(host, 'scene-1'); return null; };
    render(<Counting />);
    await waitFor(() => expect(getPanelBusLevels.mock.calls.length).toBeGreaterThan(2));
    const before = draws;
    const calls = getPanelBusLevels.mock.calls.length;
    await waitFor(() => expect(getPanelBusLevels.mock.calls.length).toBeGreaterThan(calls + 4));
    expect(draws).toBe(before);
  });

  it('with levels: false, a new level moves the strip\'s meter and does not redraw the panel', async () => {
    let draws = 0;
    let level = -60;
    const getPanelBusLevels = jest.fn(async () => { level += 1; return { leftDb: level, rightDb: -9, clipped: false }; });
    const host = makeHost({ getPanelBusLevels });
    const nothing = (): void => undefined;
    const Panel = (): React.ReactElement | null => {
      draws++;
      latest = usePanelBus(host, 'scene-1', { levels: false });
      return latest.bus && <PanelMasterStrip bus={latest.bus} meter={latest.busMeter} onVolumeChange={nothing} onMuteToggle={nothing}
        onSoloToggle={nothing} fxPickerOpen={false} onToggleFxPicker={nothing} onAddFx={nothing} onRemoveFx={nothing} onToggleFxEnabled={nothing} onShowFxEditor={nothing} />;
    };
    const { getByTestId } = render(<Panel />);
    await waitFor(() => expect(getPanelBusLevels.mock.calls.length).toBeGreaterThan(2));
    const [before, shown] = [draws, getByTestId('bus-meter-left').outerHTML];
    await waitFor(() => expect(getByTestId('bus-meter-left').outerHTML).not.toBe(shown));
    expect(latest.busMeter.getLevels()?.leftDb).toBeGreaterThan(-60);
    expect(latest.levels).toBeNull();
    expect(draws).toBe(before);
  });

  it('keeps levels null for a disengaged bus (no polling)', async () => {
    const getPanelBusLevels = jest.fn(async () => ({ leftDb: -6, rightDb: -9, clipped: false }));
    const host = makeHost({
      getPanelBusState: jest.fn(async () => busState({ engaged: false })),
      getPanelBusLevels,
    });
    render(<Probe host={host} sceneId="scene-1" />);
    await waitFor(() => expect(latest.bus?.engaged).toBe(false));
    expect(latest.levels).toBeNull();
    expect(getPanelBusLevels).not.toHaveBeenCalled();
  });

  it('mute toggle flips against current state', async () => {
    const host = makeHost({ getPanelBusState: jest.fn(async () => busState({ muted: true })) });
    render(<Probe host={host} sceneId="scene-1" />);
    await waitFor(() => expect(latest.bus?.muted).toBe(true));

    act(() => latest.onMuteToggle());
    await waitFor(() => expect(host.setPanelBusMute).toHaveBeenCalledWith('scene-1', false));
  });

  it('choices about the duck made before the first one is confirmed all reach the song', async () => {
    let stored = { engaged: false, amount: 0, presetId: 'classic', source: 'kicks', length: 'preset', kickTrackCount: 0, kickOnsetCount: 0 };
    const confirm: Array<() => void> = [];
    const setPanelBusSidechain = jest.fn((_scene: string, amount: number, presetId: string, source: string, length: string) =>
      new Promise<void>((done) => confirm.push(() => { stored = { ...stored, engaged: true, amount, presetId, source, length }; done(); })));
    const host = makeHost({ getPanelBusSidechain: jest.fn(async () => stored), setPanelBusSidechain });
    render(<Probe host={host} sceneId="scene-1" />);
    await waitFor(() => expect(latest.sidechain).not.toBeNull());

    act(() => { latest.onSidechainAmountChange(1); latest.onSidechainSourceChange('four-floor'); });
    act(() => latest.onSidechainPresetChange('hard'));
    // The first is confirmed and read back while the second is on its way: the panel keeps showing the second.
    await act(async () => { confirm[0]!(); });
    expect(latest.sidechain).toMatchObject({ amount: 1, source: 'four-floor', presetId: 'hard' });
    act(() => latest.onSidechainLengthChange('1/4'));
    await act(async () => { confirm[1]!(); confirm[2]!(); });
    expect(stored).toMatchObject({ amount: 1, presetId: 'hard', source: 'four-floor', length: '1/4' });
    expect(latest.sidechain).toEqual(stored);
  });
});
