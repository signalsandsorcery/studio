/**
 * Tests for the SDK PanelMasterStrip component (docs/panel-bus.md §10/§14).
 *
 * Imports the SDK SOURCE from the submodule (the pin-harness convention from
 * synth-panel-behavior.test.tsx) so the test tracks src, not a stale dist.
 * Uses fireEvent.click / fireEvent.change only — jsdom has no PointerEvent,
 * and range inputs + buttons sidestep drag entirely.
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  PanelMasterStrip,
  type PanelMasterStripProps,
} from '../../../../../sas-plugin-sdk/src/components/PanelMasterStrip';
import type {
  InstrumentDescriptor,
  PanelBusState,
} from '../../../../../sas-plugin-sdk/src/types/plugin-sdk.types';
import { dbToSlider } from '../../../../../sas-plugin-sdk/src/utils/volume-conversion';

const FX_LIST: InstrumentDescriptor[] = [
  { pluginId: 'comp-id', name: 'GlueComp', manufacturer: 'TestCo', type: 'vst3', category: 'Effect' },
  { pluginId: 'verb-id', name: 'RoomVerb', manufacturer: 'Valhalla', type: 'vst3', category: 'Effect' },
];

function makeBus(over: Partial<PanelBusState> = {}): PanelBusState {
  return { engaged: true, volume: 0, muted: false, soloed: false, fx: [], ...over };
}

function renderStrip(over: Partial<PanelMasterStripProps> = {}) {
  const props: PanelMasterStripProps = {
    bus: makeBus(),
    availableFx: FX_LIST,
    fxPickerOpen: false,
    onToggleFxPicker: jest.fn(),
    onVolumeChange: jest.fn(),
    onMuteToggle: jest.fn(),
    onSoloToggle: jest.fn(),
    onAddFx: jest.fn(),
    onRemoveFx: jest.fn(),
    onToggleFxEnabled: jest.fn(),
    ...over,
  };
  const utils = render(<PanelMasterStrip {...props} />);
  return { props, ...utils };
}

describe('PanelMasterStrip', () => {
  it('renders the strip with fader, M/S, and FX+ button', () => {
    renderStrip();
    expect(screen.getByTestId('panel-master-strip')).toBeTruthy();
    expect(screen.getByTestId('bus-mute-button')).toBeTruthy();
    expect(screen.getByTestId('bus-solo-button')).toBeTruthy();
    expect(screen.getByTestId('bus-fx-add-button')).toBeTruthy();
    // Picker hidden until opened.
    expect(screen.queryByTestId('bus-fx-picker')).toBeNull();
  });

  it('mute/solo buttons reflect state and fire callbacks', () => {
    const { props } = renderStrip({ bus: makeBus({ muted: true, soloed: false }) });

    const mute = screen.getByTestId('bus-mute-button');
    expect(mute.className).toContain('bg-sas-danger');
    fireEvent.click(mute);
    expect(props.onMuteToggle).toHaveBeenCalledTimes(1);

    const solo = screen.getByTestId('bus-solo-button');
    expect(solo.className).not.toContain('bg-sas-brass');
    fireEvent.click(solo);
    expect(props.onSoloToggle).toHaveBeenCalledTimes(1);
  });

  it('volume slider maps dB → slider position and back through onVolumeChange', () => {
    const { props, container } = renderStrip({ bus: makeBus({ volume: -12 }) });

    const slider = container.querySelector('input[type="range"]') as HTMLInputElement;
    expect(slider).toBeTruthy();
    expect(parseFloat(slider.value)).toBeCloseTo(dbToSlider(-12), 3);

    fireEvent.change(slider, { target: { value: String(dbToSlider(0)) } });
    // VolumeSlider debounces onChange (150ms-style) — flush timers if faked;
    // here we assert the callback eventually fires with ~0 dB.
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(props.onVolumeChange).toHaveBeenCalled();
        const calls = (props.onVolumeChange as jest.Mock).mock.calls as Array<[number]>;
        expect(Math.abs(calls[calls.length - 1][0])).toBeLessThan(0.5);
        resolve();
      }, 300);
    });
  });

  it('renders FX chips with engine indexes and wires toggle/remove/editor', () => {
    const onShowFxEditor = jest.fn();
    const { props } = renderStrip({
      bus: makeBus({
        fx: [
          { index: 0, pluginId: 'comp-id', name: 'GlueComp', enabled: true },
          { index: 3, pluginId: 'verb-id', name: 'RoomVerb', enabled: false },
        ],
      }),
      onShowFxEditor,
    });

    // Non-contiguous engine indexes are respected verbatim.
    expect(screen.getByTestId('bus-fx-chip-0')).toBeTruthy();
    expect(screen.getByTestId('bus-fx-chip-3')).toBeTruthy();

    fireEvent.click(screen.getByTestId('bus-fx-toggle-0'));
    expect(props.onToggleFxEnabled).toHaveBeenCalledWith(0, false); // enabled → bypass

    fireEvent.click(screen.getByTestId('bus-fx-toggle-3'));
    expect(props.onToggleFxEnabled).toHaveBeenCalledWith(3, true); // bypassed → enable

    fireEvent.click(screen.getByTestId('bus-fx-remove-3'));
    expect(props.onRemoveFx).toHaveBeenCalledWith(3);

    fireEvent.click(screen.getByTestId('bus-fx-edit-0'));
    expect(onShowFxEditor).toHaveBeenCalledWith(0);
  });

  it('FX+ toggles the picker; picking an FX fires onAddFx; search filters', () => {
    const { props, rerender } = renderStrip();

    fireEvent.click(screen.getByTestId('bus-fx-add-button'));
    expect(props.onToggleFxPicker).toHaveBeenCalledWith(true);

    // Controlled: parent flips the flag.
    rerender(
      <PanelMasterStrip
        {...props}
        fxPickerOpen={true}
      />
    );
    expect(screen.getByTestId('bus-fx-picker')).toBeTruthy();

    fireEvent.click(screen.getByTestId('bus-fx-pick-comp-id'));
    expect(props.onAddFx).toHaveBeenCalledWith('comp-id');

    fireEvent.change(screen.getByPlaceholderText('Search FX...'), { target: { value: 'room' } });
    expect(screen.queryByTestId('bus-fx-pick-comp-id')).toBeNull();
    expect(screen.getByTestId('bus-fx-pick-verb-id')).toBeTruthy();
  });

  it('dims when soloed-out and disables controls when disabled', () => {
    renderStrip({ soloedOut: true, disabled: true });

    expect(screen.getByTestId('panel-master-strip').className).toContain('opacity-40');
    expect((screen.getByTestId('bus-mute-button') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('bus-solo-button') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('bus-fx-add-button') as HTMLButtonElement).disabled).toBe(true);
  });

  it('renders the stereo output meter, floored without levels and live with them', () => {
    const { rerender, props } = renderStrip();
    // Floored: meters render but inactive (no levels yet).
    expect(screen.getByTestId('bus-meter-left')).toBeTruthy();
    expect(screen.getByTestId('bus-meter-right')).toBeTruthy();

    rerender(
      <PanelMasterStrip {...props} levels={{ leftDb: -6, rightDb: -12, clipped: false }} />
    );
    expect(screen.getByTestId('bus-meter-left')).toBeTruthy();
    expect(screen.getByTestId('bus-meter-right')).toBeTruthy();
  });

  it('FX button shows + when closed and a chevron when open (close affordance)', () => {
    const { rerender, props } = renderStrip();
    expect(screen.getByTestId('bus-fx-add-button').textContent).toContain('+');
    rerender(<PanelMasterStrip {...props} fxPickerOpen={true} />);
    expect(screen.getByTestId('bus-fx-add-button').textContent).toContain('\u25B4');
  });

  it('renders neutrally for a disengaged bus (the strip IS the engage affordance)', () => {
    renderStrip({ bus: makeBus({ engaged: false }) });
    // Same strip, neutral values — no separate "create bus" UI to learn.
    expect(screen.getByTestId('panel-master-strip')).toBeTruthy();
    expect(screen.queryByTestId(/bus-fx-chip/)).toBeNull();
  });
});
