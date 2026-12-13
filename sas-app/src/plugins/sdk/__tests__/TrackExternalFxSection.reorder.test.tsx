/**
 * Drag-to-reorder cases for the SDK TrackExternalFxSection (@since SDK
 * 2.51.0) — split from TrackExternalFxSection.test.tsx (new-file
 * convention; same pin-harness: SDK SOURCE imports so the test tracks src,
 * not a stale dist).
 *
 * Chips become draggable only when the host exposes moveTrackExternalFx AND
 * more than one insert is listed AND the section isn't disabled. A drop
 * calls host.moveTrackExternalFx(trackId, fromIndex, toIndex) with
 * TrackExternalFxEntry.index values and optimistically reorders the local
 * list before the converging reload.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
  TrackExternalFxSection,
} from '../../../../../sas-plugin-sdk/src/components/TrackExternalFxSection';
import type {
  PluginHost,
  TrackExternalFxEntry,
} from '../../../../../sas-plugin-sdk/src/types/plugin-sdk.types';

const TAL: TrackExternalFxEntry = { index: 2, pluginId: 'tal-id', name: 'TAL Reverb 4', enabled: true };
const COMP: TrackExternalFxEntry = { index: 3, pluginId: 'comp-id', name: 'GlueComp', enabled: true };

interface MockHost {
  getTrackExternalFx: jest.Mock;
  loadTrackExternalFx: jest.Mock;
  removeTrackExternalFx: jest.Mock;
  setTrackExternalFxEnabled: jest.Mock;
  showTrackExternalFxEditor: jest.Mock;
  moveTrackExternalFx?: jest.Mock;
  getAvailableFx: jest.Mock;
}

function makeHost(entries: TrackExternalFxEntry[] = [TAL, COMP], withMove = true): MockHost {
  const host: MockHost = {
    getTrackExternalFx: jest.fn().mockResolvedValue(entries),
    loadTrackExternalFx: jest.fn().mockResolvedValue(COMP),
    removeTrackExternalFx: jest.fn().mockResolvedValue(undefined),
    setTrackExternalFxEnabled: jest.fn().mockResolvedValue(undefined),
    showTrackExternalFxEditor: jest.fn().mockResolvedValue(undefined),
    getAvailableFx: jest.fn().mockResolvedValue([]),
  };
  if (withMove) {
    host.moveTrackExternalFx = jest.fn().mockResolvedValue(undefined);
  }
  return host;
}

const asHost = (h: MockHost): PluginHost => h as unknown as PluginHost;

function chipOrder(): string[] {
  const section = screen.getByTestId('track-external-fx-section');
  return Array.from(section.querySelectorAll('[data-testid^="track-fx-chip-"]')).map(
    (el: Element) => el.getAttribute('data-testid') ?? ''
  );
}

describe('TrackExternalFxSection — drag-to-reorder', () => {
  it('chips are draggable (with a hint) when the host supports moveTrackExternalFx', async () => {
    render(<TrackExternalFxSection host={asHost(makeHost())} trackId="t-1" />);

    const chip = await screen.findByTestId('track-fx-chip-2');
    expect(chip.getAttribute('draggable')).toBe('true');
    expect(chip.getAttribute('title')).toContain('drag to reorder');
  });

  it('dropping one chip onto another calls moveTrackExternalFx with entry indices and reorders optimistically', async () => {
    const host = makeHost();
    // Keep the host promise pending so the assertion window sees the
    // OPTIMISTIC order, not the reload result.
    let resolveMove: () => void = () => {};
    host.moveTrackExternalFx!.mockImplementation(
      () => new Promise<void>((res) => { resolveMove = res; })
    );
    render(<TrackExternalFxSection host={asHost(host)} trackId="t-1" />);

    const source = await screen.findByTestId('track-fx-chip-3');
    const target = screen.getByTestId('track-fx-chip-2');
    expect(chipOrder()).toEqual(['track-fx-chip-2', 'track-fx-chip-3']);

    fireEvent.dragStart(source);
    fireEvent.dragOver(target);
    fireEvent.drop(target);

    expect(host.moveTrackExternalFx).toHaveBeenCalledWith('t-1', 3, 2);
    // Optimistic: GlueComp (index 3) now renders before TAL (index 2).
    expect(chipOrder()).toEqual(['track-fx-chip-3', 'track-fx-chip-2']);

    resolveMove();
    // Mutation triggers the converging list reload.
    await waitFor(() => expect(host.getTrackExternalFx.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('drag-over highlights the drop target; dropping a chip on itself is a no-op', async () => {
    const host = makeHost();
    render(<TrackExternalFxSection host={asHost(host)} trackId="t-1" />);

    const source = await screen.findByTestId('track-fx-chip-3');
    fireEvent.dragStart(source);
    fireEvent.dragOver(screen.getByTestId('track-fx-chip-2'));
    expect(screen.getByTestId('track-fx-chip-2').className).toContain('ring-1');

    fireEvent.drop(source);
    expect(host.moveTrackExternalFx).not.toHaveBeenCalled();
    // Drag state cleared — no lingering highlight.
    expect(screen.getByTestId('track-fx-chip-2').className).not.toContain('ring-1');
  });

  it('chips are not draggable on hosts without moveTrackExternalFx (pre-2.51)', async () => {
    render(<TrackExternalFxSection host={asHost(makeHost([TAL, COMP], false))} trackId="t-1" />);

    const chip = await screen.findByTestId('track-fx-chip-2');
    expect(chip.getAttribute('draggable')).toBe('false');
    expect(chip.getAttribute('title')).not.toContain('drag to reorder');
  });

  it('a single insert is not draggable', async () => {
    render(<TrackExternalFxSection host={asHost(makeHost([TAL]))} trackId="t-1" />);

    const chip = await screen.findByTestId('track-fx-chip-2');
    expect(chip.getAttribute('draggable')).toBe('false');
  });

  it('a disabled section is not draggable', async () => {
    render(<TrackExternalFxSection host={asHost(makeHost())} trackId="t-1" disabled />);

    const chip = await screen.findByTestId('track-fx-chip-2');
    expect(chip.getAttribute('draggable')).toBe('false');
  });
});
