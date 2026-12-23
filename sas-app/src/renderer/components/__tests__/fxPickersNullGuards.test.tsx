// Regression tests ensuring FX/plugin pickers never crash in browser mode when
// descriptor fields (name, manufacturer, type) are undefined/missing.

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, jest } from '@jest/globals';
import { MasterFxDrawer } from '../MasterFxDrawer';
import { TrackExternalFxSection } from '../../../../../sas-plugin-sdk/src/components/TrackExternalFxSection';
import type { InstrumentDescriptor, PluginHost } from '../../../shared/types/plugin-sdk.types';

const PARTIAL_FX = [
  {
    pluginId: 'web-eq-3band',
    name: 'Web Audio 3-Band EQ',
  },
  {
    pluginId: 'mystery-fx',
  },
] as unknown as InstrumentDescriptor[];

describe('FX picker null/undefined field guards', () => {
  it('MasterFxDrawer renders and filters safely when manufacturer/type/name are undefined', () => {
    render(
      <MasterFxDrawer
        fx={[]}
        availableFx={PARTIAL_FX}
        fxLoading={false}
        onAddFx={jest.fn()}
        onRemoveFx={jest.fn()}
        onSetFxEnabled={jest.fn()}
        onShowFxEditor={jest.fn()}
        onMoveFx={jest.fn()}
        onRefreshFx={jest.fn()}
        lastError={null}
      />,
    );

    const search = screen.getByPlaceholderText(/search/i);
    fireEvent.change(search, { target: { value: 'band' } });
    expect(screen.getByText('Web Audio 3-Band EQ')).toBeTruthy();
  });

  it('TrackExternalFxSection renders and filters safely when manufacturer/type/name are undefined', async () => {
    const mockHost = {
      getTrackExternalFx: jest.fn(async () => []),
      getAvailableFx: jest.fn(async () => PARTIAL_FX),
      rescanAvailableFx: jest.fn(async () => PARTIAL_FX),
    } as unknown as PluginHost;

    render(<TrackExternalFxSection host={mockHost} trackId="trk-1" />);

    await waitFor(() => expect(mockHost.getAvailableFx).toHaveBeenCalled());
    expect(await screen.findByTestId('track-fx-pick-web-eq-3band')).toBeTruthy();
    expect(screen.getByTestId('track-fx-pick-mystery-fx')).toBeTruthy();
    const search = screen.getByPlaceholderText(/search/i);
    fireEvent.change(search, { target: { value: 'eq' } });
    expect(screen.getByTestId('track-fx-pick-web-eq-3band')).toBeTruthy();
  });
});
