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
  it('starts collapsed to VU meter and expand icon on phone width and expands/collapses on bar or button tap', () => {
    mockPhoneWidth(true);
    render(
      <PanelMasterStrip
        bus={{
          ...baseBus,
          volume: -4,
          muted: true,
          fx: [{ index: 0, pluginId: 'reverb', name: 'Reverb', enabled: true }],
        }}
        levels={{ leftDb: -6, rightDb: -9, clipped: false }}
        sidechain={{ engaged: true, amount: 0.4, presetId: 'classic', source: 'kicks', length: 'preset', kickTrackCount: 1, kickOnsetCount: 4 }}
        motion={{ engaged: true, amount: 0.25, rateQn: 0.5, shape: 'sine', target: 'filter', mode: 'lfo', filter: 'lp', patternQn: [], phase01: 0, baseHz: 18000, depthOct: 5, resonance01: 0, sweepFromHz: 200, sweepToHz: 18000, sweepCurve: 'exp' }}
        onSidechainAmountChange={jest.fn()}
        onSidechainPresetChange={jest.fn()}
        onMotionAmountChange={jest.fn()}
        onMotionRateChange={jest.fn()}
        onMotionShapeChange={jest.fn()}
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
    expect(screen.getByTestId('bus-collapsed-db').textContent).toBe('-4 dB');
    expect(screen.queryByTestId('bus-mute-button')).toBeNull();
    expect(screen.queryByTestId('bus-fx-add-button')).toBeNull();

    // Tapping anywhere on the collapsed header bar expands it.
    fireEvent.click(screen.getByTestId('panel-master-strip'));
    expect(screen.getByTestId('bus-meter')).toBeTruthy();
    expect(screen.getByTestId('bus-volume-readout').textContent).toBe('-4 dB');
    expect(screen.getByTestId('bus-mute-button').className).toContain('min-h-[36px]');
    expect(screen.getByTestId('bus-solo-button').className).toContain('min-h-[36px]');
    expect(screen.getByTestId('bus-fx-add-button').className).toContain('min-h-[36px]');
    expect(screen.getByTestId('bus-sidechain').className).toContain('w-full');
    expect(screen.getByTestId('bus-motion').className).toContain('w-full');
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
