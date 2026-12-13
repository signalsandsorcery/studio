/**
 * Tests for the PanelMasterStrip MOTION cluster (tempo-locked filter wobble).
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
  PanelBusMotionState,
  PanelBusState,
} from '../../../../../sas-plugin-sdk/src/types/plugin-sdk.types';

function makeBus(over: Partial<PanelBusState> = {}): PanelBusState {
  return { engaged: true, volume: 0, muted: false, soloed: false, fx: [], ...over };
}

function makeMotion(over: Partial<PanelBusMotionState> = {}): PanelBusMotionState {
  return {
    engaged: true,
    amount: 0.8,
    target: 'filter',
    mode: 'lfo',
    filter: 'lp',
    shape: 'sine',
    rateQn: 0.5,
    patternQn: [],
    phase01: 0,
    baseHz: 16000,
    depthOct: 4,
    resonance01: 0.35,
    sweepFromHz: 200,
    sweepToHz: 16000,
    sweepCurve: 'lin',
    ...over,
  };
}

function renderStrip(over: Partial<PanelMasterStripProps> = {}): {
  onMotionAmountChange: jest.Mock;
  onMotionRateChange: jest.Mock;
  onMotionShapeChange: jest.Mock;
} {
  const onMotionAmountChange = jest.fn();
  const onMotionRateChange = jest.fn();
  const onMotionShapeChange = jest.fn();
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
    motion: makeMotion(),
    onMotionAmountChange,
    onMotionRateChange,
    onMotionShapeChange,
    ...over,
  };
  render(<PanelMasterStrip {...props} />);
  return { onMotionAmountChange, onMotionRateChange, onMotionShapeChange };
}

describe('PanelMasterStrip motion cluster', () => {
  it('renders only when the motion props are provided', () => {
    renderStrip({ motion: null });
    expect(screen.queryByTestId('bus-motion')).toBeNull();
  });

  it('renders nothing without the handlers (partial opt-in is not a state)', () => {
    renderStrip({ onMotionRateChange: undefined });
    expect(screen.queryByTestId('bus-motion')).toBeNull();
  });

  it('shows amount as a percentage and forwards slider changes as 0..1', () => {
    const { onMotionAmountChange } = renderStrip();
    expect(screen.getByTestId('bus-motion-amount-label').textContent).toBe('80%');

    fireEvent.change(screen.getByTestId('bus-motion-amount'), { target: { value: '45' } });
    expect(onMotionAmountChange).toHaveBeenCalledWith(0.45);
  });

  it('amount 0 reads as Off', () => {
    renderStrip({ motion: makeMotion({ amount: 0 }) });
    expect(screen.getByTestId('bus-motion-amount-label').textContent).toBe('Off');
  });

  it('maps the stored period to its note-value option and forwards picks as quarter-notes', () => {
    const { onMotionRateChange } = renderStrip({ motion: makeMotion({ rateQn: 1 / 3 }) });
    expect((screen.getByTestId('bus-motion-rate') as HTMLSelectElement).value).toBe('1/8T');

    fireEvent.change(screen.getByTestId('bus-motion-rate'), { target: { value: '1/16' } });
    expect(onMotionRateChange).toHaveBeenCalledWith(0.25);
  });

  it('shows an agent-authored per-bar pattern as a disabled Pattern option', () => {
    renderStrip({ motion: makeMotion({ patternQn: [1, 1, 0.5, 1 / 3] }) });
    const select = screen.getByTestId('bus-motion-rate') as HTMLSelectElement;
    expect(select.value).toBe('pattern');
  });

  it('forwards shape changes', () => {
    const { onMotionShapeChange } = renderStrip();
    fireEvent.change(screen.getByTestId('bus-motion-shape'), { target: { value: 'square' } });
    expect(onMotionShapeChange).toHaveBeenCalledWith('square');
  });

  it('disables the controls with the strip', () => {
    renderStrip({ disabled: true });
    expect((screen.getByTestId('bus-motion-amount') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId('bus-motion-rate') as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByTestId('bus-motion-shape') as HTMLSelectElement).disabled).toBe(true);
  });

  it('renders a target select when the handler is provided and forwards picks', () => {
    const onMotionTargetChange = jest.fn();
    renderStrip({ onMotionTargetChange });
    const select = screen.getByTestId('bus-motion-target') as HTMLSelectElement;
    expect(select.value).toBe('filter');
    fireEvent.change(select, { target: { value: 'amp' } });
    expect(onMotionTargetChange).toHaveBeenCalledWith('amp');
  });

  it('offers pan as a target and forwards it', () => {
    const onMotionTargetChange = jest.fn();
    renderStrip({ onMotionTargetChange, motion: makeMotion({ target: 'pan' }) });
    const select = screen.getByTestId('bus-motion-target') as HTMLSelectElement;
    expect(select.value).toBe('pan');
    expect(Array.from(select.options).map((o) => o.value)).toContain('pan');
    fireEvent.change(select, { target: { value: 'filter' } });
    expect(onMotionTargetChange).toHaveBeenCalledWith('filter');
  });

  it('offers the random S&H shape and the 1/2 rate (pan presets round-trip)', () => {
    const { onMotionShapeChange, onMotionRateChange } = renderStrip({
      motion: makeMotion({ shape: 'random', rateQn: 2 }),
    });
    const shape = screen.getByTestId('bus-motion-shape') as HTMLSelectElement;
    expect(shape.value).toBe('random');
    fireEvent.change(shape, { target: { value: 'sine' } });
    expect(onMotionShapeChange).toHaveBeenCalledWith('sine');

    const rate = screen.getByTestId('bus-motion-rate') as HTMLSelectElement;
    expect(rate.value).toBe('1/2'); // rateQn 2 maps to the new option, not "Custom"
    fireEvent.change(rate, { target: { value: '1/2' } });
    expect(onMotionRateChange).toHaveBeenCalledWith(2);
  });

  it('coexists with the sidechain cluster', () => {
    renderStrip({
      sidechain: {
        engaged: true,
        amount: 0.5,
        presetId: 'classic',
        source: 'kicks',
        kickTrackCount: 1,
        kickOnsetCount: 4,
      },
      onSidechainAmountChange: jest.fn(),
      onSidechainPresetChange: jest.fn(),
    });
    expect(screen.getByTestId('bus-sidechain')).toBeTruthy();
    expect(screen.getByTestId('bus-motion')).toBeTruthy();
  });
});
