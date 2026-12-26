/** Mobile collapse/expand behavior for PanelMasterStrip (< 640px). */
import React from 'react';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render, screen } from '@testing-library/react';
import { PanelMasterStrip } from '../../../../../sas-plugin-sdk/src/components/PanelMasterStrip';
import type { PanelBusState } from '../../../../../sas-plugin-sdk/src/types/plugin-sdk.types';

const originalMatchMedia = window.matchMedia;

function mockPhoneWidth(matches: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: query.includes('max-width: 639px') ? matches : false,
      media: query,
      onchange: null,
      addListener: jest.fn(),
      removeListener: jest.fn(),
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      dispatchEvent: jest.fn(),
    }),
  });
}

const baseBus: PanelBusState = {
  engaged: true,
  volume: 0,
  muted: false,
  soloed: false,
  fx: [],
};

afterEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: originalMatchMedia,
  });
});

describe('PanelMasterStrip mobile collapse/expand', () => {
  it('starts collapsed to VU meter and expand icon on phone width and expands/collapses on tap', () => {
    mockPhoneWidth(true);
    render(
      <PanelMasterStrip
        bus={{
          ...baseBus,
          muted: true,
          fx: [{ index: 0, pluginId: 'reverb', name: 'Reverb', enabled: true }],
        }}
        levels={{ leftDb: -6, rightDb: -9, clipped: false }}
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

    expect(screen.getByTestId('bus-meter')).toBeTruthy();
    expect(screen.getByTestId('bus-collapsed-muted')).toBeTruthy();
    expect(screen.getByTestId('bus-collapsed-fx-dot')).toBeTruthy();
    expect(screen.queryByTestId('bus-mute-button')).toBeNull();
    expect(screen.queryByTestId('bus-fx-add-button')).toBeNull();

    const toggle = screen.getByTestId('bus-mobile-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(toggle);
    expect(screen.getByTestId('bus-mute-button')).toBeTruthy();
    expect(screen.getByTestId('bus-solo-button')).toBeTruthy();
    expect(screen.getByTestId('bus-fx-add-button')).toBeTruthy();
    expect(screen.getByTestId('bus-mobile-toggle').getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(screen.getByTestId('bus-mobile-toggle'));
    expect(screen.queryByTestId('bus-mute-button')).toBeNull();
    expect(screen.getByTestId('bus-meter')).toBeTruthy();
  });

  it('keeps full bus controls visible without a mobile toggle on desktop width', () => {
    mockPhoneWidth(false);
    render(
      <PanelMasterStrip
        bus={baseBus}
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

    expect(screen.getByTestId('bus-mute-button')).toBeTruthy();
    expect(screen.queryByTestId('bus-mobile-toggle')).toBeNull();
  });
});
