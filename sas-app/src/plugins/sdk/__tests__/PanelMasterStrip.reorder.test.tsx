/**
 * Drag-to-reorder cases for the SDK PanelMasterStrip FX chips (@since SDK
 * 2.53.0) — split from PanelMasterStrip.test.tsx (new-file convention; same
 * pin-harness: SDK SOURCE imports so the test tracks src, not a stale dist).
 *
 * The strip is prop-driven: chips become draggable only when the optional
 * `onMoveFx` prop is provided (the panel-core shell gates it on host
 * support) AND more than one FX is on the chain AND the strip isn't
 * disabled. A drop calls onMoveFx(fromIndex, toIndex) with
 * `PanelBusFxEntry.index` values; the optimistic reorder lives in
 * usePanelBus, not here.
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  PanelMasterStrip,
  type PanelMasterStripProps,
} from '../../../../../sas-plugin-sdk/src/components/PanelMasterStrip';
import type { PanelBusState } from '../../../../../sas-plugin-sdk/src/types/plugin-sdk.types';

const TWO_FX = [
  { index: 0, pluginId: 'comp-id', name: 'GlueComp', enabled: true },
  { index: 1, pluginId: 'verb-id', name: 'RoomVerb', enabled: true },
];

function makeBus(over: Partial<PanelBusState> = {}): PanelBusState {
  return { engaged: true, volume: 0, muted: false, soloed: false, fx: TWO_FX, ...over };
}

function renderStrip(over: Partial<PanelMasterStripProps> = {}) {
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
    onMoveFx: jest.fn(),
    ...over,
  };
  const utils = render(<PanelMasterStrip {...props} />);
  return { props, ...utils };
}

describe('PanelMasterStrip — FX drag-to-reorder', () => {
  it('chips are draggable (with a hint) when onMoveFx is provided', () => {
    renderStrip();

    const chip = screen.getByTestId('bus-fx-chip-0');
    expect(chip.getAttribute('draggable')).toBe('true');
    expect(chip.getAttribute('title')).toContain('drag to reorder');
  });

  it('dropping one chip onto another calls onMoveFx with entry indices', () => {
    const { props } = renderStrip();

    fireEvent.dragStart(screen.getByTestId('bus-fx-chip-1'));
    fireEvent.dragOver(screen.getByTestId('bus-fx-chip-0'));
    fireEvent.drop(screen.getByTestId('bus-fx-chip-0'));

    expect(props.onMoveFx).toHaveBeenCalledWith(1, 0);
  });

  it('drag-over highlights the drop target; dropping a chip on itself is a no-op', () => {
    const { props } = renderStrip();

    fireEvent.dragStart(screen.getByTestId('bus-fx-chip-1'));
    fireEvent.dragOver(screen.getByTestId('bus-fx-chip-0'));
    expect(screen.getByTestId('bus-fx-chip-0').className).toContain('ring-1');

    fireEvent.drop(screen.getByTestId('bus-fx-chip-1'));
    expect(props.onMoveFx).not.toHaveBeenCalled();
    // Drag state cleared — no lingering highlight.
    expect(screen.getByTestId('bus-fx-chip-0').className).not.toContain('ring-1');
  });

  it('chips are not draggable without onMoveFx (pre-2.53 hosts)', () => {
    renderStrip({ onMoveFx: undefined });

    expect(screen.getByTestId('bus-fx-chip-0').getAttribute('draggable')).toBe('false');
    expect(screen.getByTestId('bus-fx-chip-0').getAttribute('title')).not.toContain('drag to reorder');
  });

  it('a single FX is not draggable', () => {
    renderStrip({ bus: makeBus({ fx: [TWO_FX[0]] }) });

    expect(screen.getByTestId('bus-fx-chip-0').getAttribute('draggable')).toBe('false');
  });

  it('a disabled strip is not draggable', () => {
    renderStrip({ disabled: true });

    expect(screen.getByTestId('bus-fx-chip-0').getAttribute('draggable')).toBe('false');
  });
});
