/**
 * Tests for the SDK TrackExternalFxSection (+ its TrackDrawer integration) —
 * the drawer FX-tab block for a track's third-party VST3/AU inserts.
 *
 * Imports the SDK SOURCE from the submodule (the pin-harness convention from
 * PanelMasterStrip.test.tsx) so the test tracks src, not a stale dist. The
 * section is self-contained (host + trackId), so a mock host object stands in
 * for the whole main-process stack.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
  TrackExternalFxSection,
} from '../../../../../sas-plugin-sdk/src/components/TrackExternalFxSection';
import { TrackDrawer } from '../../../../../sas-plugin-sdk/src/components/TrackDrawer';
import type {
  InstrumentDescriptor,
  PluginHost,
  TrackExternalFxEntry,
} from '../../../../../sas-plugin-sdk/src/types/plugin-sdk.types';

const FX_LIST: InstrumentDescriptor[] = [
  { pluginId: 'comp-id', name: 'GlueComp', manufacturer: 'TestCo', type: 'vst3', category: 'Effect' },
  { pluginId: 'verb-id', name: 'RoomVerb', manufacturer: 'Valhalla', type: 'vst3', category: 'Effect' },
];

const TAL_ENTRY: TrackExternalFxEntry = { index: 2, pluginId: 'tal-id', name: 'TAL Reverb 4', enabled: true };

interface MockHost {
  getTrackExternalFx: jest.Mock;
  loadTrackExternalFx: jest.Mock;
  removeTrackExternalFx: jest.Mock;
  setTrackExternalFxEnabled: jest.Mock;
  showTrackExternalFxEditor: jest.Mock;
  getAvailableFx: jest.Mock;
  rescanAvailableFx?: jest.Mock;
}

function makeHost(entries: TrackExternalFxEntry[] = [TAL_ENTRY]): MockHost {
  return {
    getTrackExternalFx: jest.fn().mockResolvedValue(entries),
    loadTrackExternalFx: jest.fn().mockResolvedValue({ index: 3, pluginId: 'comp-id', name: 'GlueComp', enabled: true }),
    removeTrackExternalFx: jest.fn().mockResolvedValue(undefined),
    setTrackExternalFxEnabled: jest.fn().mockResolvedValue(undefined),
    showTrackExternalFxEditor: jest.fn().mockResolvedValue(undefined),
    getAvailableFx: jest.fn().mockResolvedValue(FX_LIST),
  };
}

const asHost = (h: MockHost): PluginHost => h as unknown as PluginHost;

describe('TrackExternalFxSection', () => {
  it('renders nothing on hosts without the surface (pre-2.39)', () => {
    const host = { getAvailableFx: jest.fn() } as unknown as PluginHost;
    const { container } = render(
      <TrackExternalFxSection host={host} trackId="t-1" />
    );
    expect(container.firstChild).toBeNull();
  });

  it('loads the track FX list on mount and renders chips', async () => {
    const host = makeHost();
    render(<TrackExternalFxSection host={asHost(host)} trackId="t-1" />);

    const chip = await screen.findByTestId('track-fx-chip-2');
    expect(chip.textContent).toContain('TAL Reverb 4');
    expect(host.getTrackExternalFx).toHaveBeenCalledWith('t-1');
    // The picker IS the FX tab — it is up from the start, no FX + dive.
    expect(await screen.findByTestId('track-fx-picker')).toBeTruthy();
  });

  it('renders a bypassed chip dimmed and toggles enable state on dot click', async () => {
    const host = makeHost([{ ...TAL_ENTRY, enabled: false }]);
    render(<TrackExternalFxSection host={asHost(host)} trackId="t-1" />);

    const chip = await screen.findByTestId('track-fx-chip-2');
    expect(chip.className).toContain('text-sas-muted/50');

    fireEvent.click(screen.getByTestId('track-fx-toggle-2'));
    await waitFor(() => expect(host.setTrackExternalFxEnabled).toHaveBeenCalledWith('t-1', 2, true));
    // Mutation triggers a list reload.
    await waitFor(() => expect(host.getTrackExternalFx.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('remove ✕ calls removeTrackExternalFx', async () => {
    const host = makeHost();
    render(<TrackExternalFxSection host={asHost(host)} trackId="t-1" />);

    fireEvent.click(await screen.findByTestId('track-fx-remove-2'));
    await waitFor(() => expect(host.removeTrackExternalFx).toHaveBeenCalledWith('t-1', 2));
  });

  it('clicking the chip name opens the native editor', async () => {
    const host = makeHost();
    render(<TrackExternalFxSection host={asHost(host)} trackId="t-1" />);

    fireEvent.click(await screen.findByTestId('track-fx-edit-2'));
    await waitFor(() => expect(host.showTrackExternalFxEditor).toHaveBeenCalledWith('t-1', 2));
  });

  it('loads descriptors with the section (no click) and keeps the grid up after picking', async () => {
    const host = makeHost();
    render(<TrackExternalFxSection host={asHost(host)} trackId="t-1" />);
    await screen.findByTestId('track-fx-chip-2');

    // The descriptor read rides the mount now that the toggle no longer gates
    // the grid — still one cache read, not one per render.
    const pick = await screen.findByTestId('track-fx-pick-comp-id');
    expect(host.getAvailableFx).toHaveBeenCalledTimes(1);

    fireEvent.click(pick);
    await waitFor(() => expect(host.loadTrackExternalFx).toHaveBeenCalledWith('t-1', 'comp-id'));
    // Picking leaves the grid up — stacking a second FX costs no re-open.
    expect(screen.getByTestId('track-fx-picker')).toBeTruthy();
  });

  it('FX ▴ collapses the picker and FX + brings it back', async () => {
    const host = makeHost();
    render(<TrackExternalFxSection host={asHost(host)} trackId="t-1" />);
    await screen.findByTestId('track-fx-picker');

    fireEvent.click(screen.getByTestId('track-fx-add-button'));
    expect(screen.queryByTestId('track-fx-picker')).toBeNull();

    fireEvent.click(screen.getByTestId('track-fx-add-button'));
    expect(await screen.findByTestId('track-fx-picker')).toBeTruthy();
  });

  it('adds two FX back-to-back with no intervening click', async () => {
    const host = makeHost();
    render(<TrackExternalFxSection host={asHost(host)} trackId="t-1" />);

    fireEvent.click(await screen.findByTestId('track-fx-pick-comp-id'));
    await waitFor(() => expect(host.loadTrackExternalFx).toHaveBeenCalledWith('t-1', 'comp-id'));
    fireEvent.click(await screen.findByTestId('track-fx-pick-verb-id'));
    await waitFor(() => expect(host.loadTrackExternalFx).toHaveBeenCalledWith('t-1', 'verb-id'));
    expect(host.loadTrackExternalFx).toHaveBeenCalledTimes(2);
  });

  it('Refresh runs a real re-scan (host.rescanAvailableFx) and surfaces recovered FX', async () => {
    const host = makeHost();
    host.rescanAvailableFx = jest.fn().mockResolvedValue([
      ...FX_LIST,
      { pluginId: 'knock-id', name: 'KNOCK', manufacturer: 'Plugins That Knock', type: 'vst3', category: 'Effect' },
    ]);
    render(<TrackExternalFxSection host={asHost(host)} trackId="t-1" />);
    await screen.findByTestId('track-fx-chip-2');

    // The mount read hits the cache (getAvailableFx), never a rescan.
    await screen.findByTestId('track-fx-pick-comp-id');
    expect(host.rescanAvailableFx).not.toHaveBeenCalled();
    expect(screen.queryByTestId('track-fx-pick-knock-id')).toBeNull();

    // Refresh takes the real re-scan path (clears the blacklist engine-side),
    // so a previously-blacklisted plugin like KNOCK now appears.
    fireEvent.click(screen.getByText('Refresh'));
    await waitFor(() => expect(host.rescanAvailableFx).toHaveBeenCalledTimes(1));
    await screen.findByTestId('track-fx-pick-knock-id');
    expect(host.getAvailableFx).toHaveBeenCalledTimes(1); // only the initial cache read
  });

  it('the picker search filters by name/manufacturer', async () => {
    const host = makeHost();
    render(<TrackExternalFxSection host={asHost(host)} trackId="t-1" />);
    await screen.findByTestId('track-fx-pick-comp-id');

    fireEvent.change(screen.getByPlaceholderText('Search FX...'), { target: { value: 'valhalla' } });
    expect(screen.queryByTestId('track-fx-pick-comp-id')).toBeNull();
    expect(screen.getByTestId('track-fx-pick-verb-id')).toBeTruthy();
  });

  it('disabled prop disables every control', async () => {
    const host = makeHost();
    render(<TrackExternalFxSection host={asHost(host)} trackId="t-1" disabled />);
    await screen.findByTestId('track-fx-chip-2');

    expect((screen.getByTestId('track-fx-toggle-2') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('track-fx-remove-2') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('track-fx-add-button') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('TrackDrawer externalFxHost integration', () => {
  function renderDrawer(externalFxHost?: PluginHost) {
    return render(
      <TrackDrawer
        activeTab="fx"
        trackId="t-1"
        externalFxHost={externalFxHost}
      />
    );
  }

  it('renders the external-FX section inside the FX tab when a host is provided', async () => {
    const host = makeHost();
    renderDrawer(asHost(host));

    expect(screen.getByTestId('sdk-drawer-fx')).toBeTruthy();
    expect(await screen.findByTestId('track-external-fx-section')).toBeTruthy();
    expect(host.getTrackExternalFx).toHaveBeenCalledWith('t-1');
  });

  it('keeps a built-ins-only FX tab when externalFxHost is omitted', () => {
    renderDrawer(undefined);
    expect(screen.getByTestId('sdk-drawer-fx')).toBeTruthy();
    expect(screen.queryByTestId('track-external-fx-section')).toBeNull();
  });
});
