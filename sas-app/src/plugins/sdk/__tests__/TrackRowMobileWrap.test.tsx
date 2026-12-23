/**
 * @jest-environment jsdom
 */
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }), { virtual: true });

import React from 'react';
import { render, screen } from '@testing-library/react';
import { TrackRow } from '../../../../../sas-plugin-sdk/src/components/TrackRow';
import { PanelMasterStrip } from '../../../../../sas-plugin-sdk/src/components/PanelMasterStrip';

describe('Mobile 390px flex-wrap & clip-free layout (TrackRow & PanelMasterStrip)', () => {
  it('TrackRow applies flex-wrap on mobile (<sm) and preserves sm:flex-nowrap on desktop', () => {
    render(
      <TrackRow
        track={{ id: 'trk-1', name: 'Kick' }}
        prompt="punchy kick"
        runtimeState={{ muted: false, solo: false, volume: 0.8, pan: 0 }}
        drawerOpen={false}
        drawerTab="fx"
        onPromptChange={jest.fn()}
        onGenerate={jest.fn()}
        onCopy={jest.fn()}
        onDelete={jest.fn()}
        onShuffle={jest.fn()}
        onToggleFxDrawer={jest.fn()}
        onToggleDrawer={jest.fn()}
        onMuteToggle={jest.fn()}
        onSoloToggle={jest.fn()}
        onVolumeChange={jest.fn()}
        onPanChange={jest.fn()}
      />,
    );

    const row = screen.getByTestId('sdk-track-row');
    expect(row.className).toContain('flex-wrap');
    expect(row.className).toContain('sm:flex-nowrap');

    const content = screen.getByTestId('sdk-track-content');
    expect(content.className).toContain('min-w-[200px]');
    expect(content.className).toContain('sm:min-w-0');

    expect(screen.getByTestId('sdk-mute-button')).toBeTruthy();
    expect(screen.getByTestId('sdk-solo-button')).toBeTruthy();
    expect(screen.getByTestId('sdk-delete-button')).toBeTruthy();
    expect(screen.getByTestId('sdk-plugin-button')).toBeTruthy();
  });

  it('PanelMasterStrip FX chip container wraps on mobile (<sm) without horizontal clipping', () => {
    render(
      <PanelMasterStrip
        bus={{
          engaged: true,
          volume: 0,
          muted: false,
          soloed: false,
          fx: [
            { index: 0, pluginId: 'eq-1', name: 'EQ', enabled: true },
            { index: 1, pluginId: 'comp-1', name: 'Comp', enabled: true },
          ],
        }}
        fxPickerOpen={false}
        onToggleFxPicker={jest.fn()}
        onVolumeChange={jest.fn()}
        onMuteToggle={jest.fn()}
        onSoloToggle={jest.fn()}
        onAddFx={jest.fn()}
        onRemoveFx={jest.fn()}
        onToggleFxEnabled={jest.fn()}
      />,
    );

    const chip0 = screen.getByTestId('bus-fx-chip-0');
    const chipsWrap = chip0.parentElement;
    expect(chipsWrap?.className).toContain('flex-wrap');
    expect(chipsWrap?.className).toContain('sm:flex-nowrap');
    expect(chipsWrap?.className).toContain('max-w-full');
    expect(chipsWrap?.className).toContain('sm:max-w-[45%]');
  });
});
