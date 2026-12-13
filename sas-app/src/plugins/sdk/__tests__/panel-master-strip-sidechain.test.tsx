/**
 * Tests for the PanelMasterStrip SIDECHAIN cluster (kick→bass ducking).
 *
 * Imports the SDK SOURCE from the submodule (pin-harness convention from
 * PanelMasterStrip.test.tsx) so the test tracks src, not a stale dist.
 * fireEvent.change on the range input sidesteps jsdom's missing PointerEvent.
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  PanelMasterStrip,
  type PanelMasterStripProps,
} from '../../../../../sas-plugin-sdk/src/components/PanelMasterStrip';
import type {
  PanelBusSidechainState,
  PanelBusState,
} from '../../../../../sas-plugin-sdk/src/types/plugin-sdk.types';

function makeBus(over: Partial<PanelBusState> = {}): PanelBusState {
  return { engaged: true, volume: 0, muted: false, soloed: false, fx: [], ...over };
}

function makeSidechain(over: Partial<PanelBusSidechainState> = {}): PanelBusSidechainState {
  return {
    engaged: true,
    amount: 0.6,
    presetId: 'classic',
    source: 'kicks',
    kickTrackCount: 1,
    kickOnsetCount: 4,
    ...over,
  };
}

function renderStrip(over: Partial<PanelMasterStripProps> = {}): {
  onSidechainAmountChange: jest.Mock;
  onSidechainPresetChange: jest.Mock;
} {
  const onSidechainAmountChange = jest.fn();
  const onSidechainPresetChange = jest.fn();
  const props: PanelMasterStripProps = {
    bus: makeBus(),
    availableFx: [],
    fxPickerOpen: false,
    onToggleFxPicker: jest.fn(),
    onVolumeChange: jest.fn(),
    onMuteToggle: jest.fn(),
    onSoloToggle: jest.fn(),
    onAddFx: jest.fn(),
    onRemoveFx: jest.fn(),
    onToggleFxEnabled: jest.fn(),
    sidechain: makeSidechain(),
    onSidechainAmountChange,
    onSidechainPresetChange,
    ...over,
  };
  render(<PanelMasterStrip {...props} />);
  return { onSidechainAmountChange, onSidechainPresetChange };
}

describe('PanelMasterStrip sidechain cluster', () => {
  it('renders only when the sidechain props are provided', () => {
    renderStrip({ sidechain: null });
    expect(screen.queryByTestId('bus-sidechain')).toBeNull();
  });

  it('renders nothing without the handlers (partial opt-in is not a state)', () => {
    renderStrip({ onSidechainAmountChange: undefined });
    expect(screen.queryByTestId('bus-sidechain')).toBeNull();
  });

  it('shows amount as a percentage and forwards slider changes as 0..1', () => {
    const { onSidechainAmountChange } = renderStrip();
    expect(screen.getByTestId('bus-sidechain-amount-label').textContent).toBe('60%');

    fireEvent.change(screen.getByTestId('bus-sidechain-amount'), { target: { value: '85' } });
    expect(onSidechainAmountChange).toHaveBeenCalledWith(0.85);
  });

  it('amount 0 reads as Off', () => {
    renderStrip({ sidechain: makeSidechain({ amount: 0 }) });
    expect(screen.getByTestId('bus-sidechain-amount-label').textContent).toBe('Off');
  });

  it('forwards preset changes', () => {
    const { onSidechainPresetChange } = renderStrip();
    fireEvent.change(screen.getByTestId('bus-sidechain-preset'), { target: { value: 'hard' } });
    expect(onSidechainPresetChange).toHaveBeenCalledWith('hard');
  });

  it('hints when the duck is armed but the scene has no kicks', () => {
    renderStrip({ sidechain: makeSidechain({ amount: 0.5, kickOnsetCount: 0, kickTrackCount: 0 }) });
    expect(screen.getByTestId('bus-sidechain-no-kicks')).toBeTruthy();
  });

  it('shows no kick hint while the duck is off or kicks exist', () => {
    renderStrip({ sidechain: makeSidechain({ amount: 0, kickOnsetCount: 0 }) });
    expect(screen.queryByTestId('bus-sidechain-no-kicks')).toBeNull();
  });

  it('renders a source select when the handler is provided; ghost silences the no-kicks hint', () => {
    const onSidechainSourceChange = jest.fn();
    renderStrip({
      onSidechainSourceChange,
      sidechain: makeSidechain({ amount: 0.5, source: 'four-floor', kickOnsetCount: 0, kickTrackCount: 0 }),
    });
    const select = screen.getByTestId('bus-sidechain-source') as HTMLSelectElement;
    expect(select.value).toBe('four-floor');
    // Ghost grid pumps without kicks — the amber hint must NOT show.
    expect(screen.queryByTestId('bus-sidechain-no-kicks')).toBeNull();
    fireEvent.change(select, { target: { value: 'eighths' } });
    expect(onSidechainSourceChange).toHaveBeenCalledWith('eighths');
  });

  it('renders a length select when the handler is provided; defaults to the preset span', () => {
    const onSidechainLengthChange = jest.fn();
    renderStrip({ onSidechainLengthChange });
    const select = screen.getByTestId('bus-sidechain-length') as HTMLSelectElement;
    // No length on the state (pre-3.2.0 host, or never touched) reads as 'preset'.
    expect(select.value).toBe('preset');
    fireEvent.change(select, { target: { value: '1/4' } });
    expect(onSidechainLengthChange).toHaveBeenCalledWith('1/4');
  });

  it('reflects the persisted length and offers every division', () => {
    renderStrip({
      onSidechainLengthChange: jest.fn(),
      sidechain: makeSidechain({ length: 'bar' }),
    });
    const select = screen.getByTestId('bus-sidechain-length') as HTMLSelectElement;
    expect(select.value).toBe('bar');
    expect(Array.from(select.options).map((o) => o.value)).toEqual([
      'preset',
      '1/8',
      '1/4',
      '1/2',
      'bar',
    ]);
  });

  it('hides the length select on hosts without the handler (pre-3.2.0)', () => {
    renderStrip();
    expect(screen.queryByTestId('bus-sidechain-length')).toBeNull();
  });

  it('disables the controls with the strip', () => {
    renderStrip({ disabled: true, onSidechainLengthChange: jest.fn() });
    expect((screen.getByTestId('bus-sidechain-amount') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId('bus-sidechain-preset') as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByTestId('bus-sidechain-length') as HTMLSelectElement).disabled).toBe(true);
  });
});
