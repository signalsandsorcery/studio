import { describe, it, expect, jest } from '@jest/globals';
import React from 'react';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { TrackExternalFxSection } from '../../../../../sas-plugin-sdk/src/components/TrackExternalFxSection';
import { TrackDrawer } from '../../../../../sas-plugin-sdk/src/components/TrackDrawer';
import { useTrackExternalFx } from '../../../../../sas-plugin-sdk/src/hooks/useTrackExternalFx';
import type { PluginHost } from '../../../../../sas-plugin-sdk/src/types/plugin-sdk.types';

describe('TrackExternalFxSection & TrackDrawer browser-mode empty state & 390px fit', () => {
  it('renders clean empty state in TrackExternalFxSection with mobile-safe classes when no VSTs exist', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const host = {
        getTrackExternalFx: jest.fn(async () => []),
        loadTrackExternalFx: jest.fn(async () => ({ index: 0, pluginId: '', name: '', enabled: true })),
        removeTrackExternalFx: jest.fn(async () => undefined),
        setTrackExternalFxEnabled: jest.fn(async () => undefined),
        showTrackExternalFxEditor: jest.fn(async () => undefined),
        getAvailableFx: jest.fn(async () => []),
        rescanAvailableFx: jest.fn(async () => []),
      } as unknown as PluginHost;

      render(<TrackExternalFxSection host={host} trackId="trk-1" />);

      await waitFor(() => {
        expect(screen.getByText('No FX plugins found')).toBeTruthy();
      });
      expect(screen.getByText('none')).toBeTruthy();

      const addBtn = screen.getByTestId('track-fx-add-button');
      expect(addBtn.className).toContain('min-h-[36px] sm:min-h-0');

      const search = screen.getByPlaceholderText('Search FX...');
      expect(search.className).toContain('min-w-0');
      expect(search.className).toContain('text-base sm:text-xs');

      const emptyMsg = screen.getByText('No FX plugins found');
      expect(emptyMsg.className).toContain('col-span-2 sm:col-span-3');
      expect(emptyMsg.parentElement?.className).toContain('grid-cols-2 sm:grid-cols-3');

      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('asks again when the picker opens next, when the first scan had not found anything yet', async () => {
    const scanned: unknown[] = [];
    const host = {
      getTrackExternalFx: jest.fn(async () => []),
      loadTrackExternalFx: jest.fn(async () => undefined),
      getAvailableFx: jest.fn(async () => [...scanned]),
    } as unknown as PluginHost;
    const { result } = renderHook(() => useTrackExternalFx(host, 'trk-1'));
    await waitFor(() => expect(host.getAvailableFx).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.fxLoading).toBe(false));
    scanned.push({ pluginId: 'comp-id', name: 'GlueComp', manufacturer: 'T', type: 'vst3', category: 'Effect' });
    act(() => result.current.setPickerOpen(false));
    act(() => result.current.setPickerOpen(true));
    await waitFor(() => expect(result.current.availableFx).toHaveLength(1));
  });

  it('renders TrackDrawer Synth tab with mobile-safe search input and 2-col mobile grid', () => {
    render(
      <TrackDrawer
        activeTab="pick"
        trackId="trk-1"
        onTabChange={jest.fn()}
        instruments={[]}
        currentPluginId={null}
        isLoading={false}
        onSelect={jest.fn()}
        onRefresh={jest.fn()}
      />,
    );

    const search = screen.getByPlaceholderText('Search instruments...');
    expect(search.className).toContain('min-w-0');
    expect(search.className).toContain('text-base sm:text-xs');

    const defaultBtn = screen.getByTitle('Simulacrum — Default instrument');
    expect(defaultBtn.parentElement?.className).toContain('grid-cols-2 sm:grid-cols-3');
  });
});
