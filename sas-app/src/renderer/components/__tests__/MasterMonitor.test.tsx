/**
 * MasterStrip + MasterFxDrawer — the master monitor surface in the transport bar.
 *
 * What matters here beyond the usual wiring:
 *   - The drawer states the monitor-only guarantee where the user is about to
 *     load a plugin. That copy is load-bearing, not decoration: it is the only
 *     place the UI explains why a room-correction plugin here cannot leak into
 *     an export.
 *   - Slot indices are positional, so every mutation callback must report the
 *     index the engine gave us, not the array position at render time.
 */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';

import { MasterStrip } from '../MasterStrip';
import { MasterFxDrawer } from '../MasterFxDrawer';
import type { MasterMonitorFxEntry } from '../../../shared/types/master-monitor.types';
import type { InstrumentDescriptor } from '../../../shared/types/plugin-sdk.types';

const LEVELS = { leftDb: -12, rightDb: -9, active: true };

const FX: MasterMonitorFxEntry[] = [
  { index: 0, pluginId: 'vst3:soundid', name: 'SoundID Reference', enabled: true },
  { index: 1, pluginId: 'vst3:realphones', name: 'Realphones', enabled: false },
];

const AVAILABLE: InstrumentDescriptor[] = [
  {
    pluginId: 'vst3:proq4',
    name: 'Pro-Q 4',
    manufacturer: 'FabFilter',
    type: 'vst3',
    category: 'EQ',
  },
  {
    pluginId: 'vst3:realphones',
    name: 'Realphones',
    manufacturer: 'dSONIQ',
    type: 'vst3',
    category: 'Reverb',
  },
];

const drawerProps = {
  fx: FX,
  availableFx: AVAILABLE,
  fxLoading: false,
  lastError: null,
  onRefreshFx: jest.fn(),
  onAddFx: jest.fn(),
  onRemoveFx: jest.fn(),
  onMoveFx: jest.fn(),
  onSetFxEnabled: jest.fn(),
  onShowFxEditor: jest.fn(),
};

beforeEach(() => jest.clearAllMocks());

describe('MasterStrip', () => {
  test('renders a stereo pair of meters', () => {
    render(
      <MasterStrip levels={LEVELS} fxCount={0} drawerOpen={false} onToggleDrawer={jest.fn()} />
    );
    expect(screen.getByTestId('master-meter-left')).toBeTruthy();
    expect(screen.getByTestId('master-meter-right')).toBeTruthy();
  });

  test('shows the loaded FX count and the collapsed affordance', () => {
    render(
      <MasterStrip levels={LEVELS} fxCount={2} drawerOpen={false} onToggleDrawer={jest.fn()} />
    );
    // ▴ = "opens upward", which is where the drawer actually appears.
    expect(screen.getByTestId('master-fx-toggle').textContent).toContain('MASTER FX 2 ▴');
  });

  test('omits the count when the chain is empty', () => {
    render(
      <MasterStrip levels={LEVELS} fxCount={0} drawerOpen={false} onToggleDrawer={jest.fn()} />
    );
    expect(screen.getByTestId('master-fx-toggle').textContent).toContain('MASTER FX ▴');
  });

  test('toggles the drawer open and closed', () => {
    const onToggleDrawer = jest.fn();
    const { rerender } = render(
      <MasterStrip levels={LEVELS} fxCount={0} drawerOpen={false} onToggleDrawer={onToggleDrawer} />
    );
    fireEvent.click(screen.getByTestId('master-fx-toggle'));
    expect(onToggleDrawer).toHaveBeenCalledWith(true);

    rerender(
      <MasterStrip levels={LEVELS} fxCount={0} drawerOpen onToggleDrawer={onToggleDrawer} />
    );
    fireEvent.click(screen.getByTestId('master-fx-toggle'));
    expect(onToggleDrawer).toHaveBeenLastCalledWith(false);
  });
});

describe('MasterFxDrawer', () => {
  test('states the monitor-only guarantee', () => {
    render(<MasterFxDrawer {...drawerProps} />);
    expect(
      screen.getByText(/Monitor only — never printed to renders, freezes or exports/i)
    ).toBeTruthy();
  });

  test('welds to the top edge so it reads as opening upward', () => {
    render(<MasterFxDrawer {...drawerProps} />);
    const drawer = screen.getByTestId('master-fx-drawer');
    // Mirror of the track drawer's border-t-0/rounded-b-sm, which welds downward.
    expect(drawer.className).toContain('border-b-0');
    expect(drawer.className).toContain('rounded-t-sm');
  });

  test('renders a chip per loaded slot, marking bypassed ones', () => {
    render(<MasterFxDrawer {...drawerProps} />);
    expect(screen.getByTestId('master-fx-chip-0').textContent).toContain('SoundID Reference');
    expect(screen.getByTestId('master-fx-bypass-0').textContent).toContain('●');
    // Slot 1 is bypassed.
    expect(screen.getByTestId('master-fx-bypass-1').textContent).toContain('○');
  });

  test('bypass toggles report the engine slot index, not the array position', () => {
    render(<MasterFxDrawer {...drawerProps} />);
    fireEvent.click(screen.getByTestId('master-fx-bypass-1'));
    expect(drawerProps.onSetFxEnabled).toHaveBeenCalledWith(1, true);
  });

  test('removing a slot passes its index', () => {
    render(<MasterFxDrawer {...drawerProps} />);
    fireEvent.click(screen.getByTestId('master-fx-remove-0'));
    expect(drawerProps.onRemoveFx).toHaveBeenCalledWith(0);
  });

  test('clicking a slot name opens the plugin editor — how a SoundID profile gets picked', () => {
    render(<MasterFxDrawer {...drawerProps} />);
    fireEvent.click(screen.getByTestId('master-fx-edit-0'));
    expect(drawerProps.onShowFxEditor).toHaveBeenCalledWith(0);
  });

  test('the picker is open on mount — no extra click to see the options', () => {
    render(<MasterFxDrawer {...drawerProps} />);
    expect(screen.getByTestId('master-fx-pick-vst3:proq4')).toBeTruthy();
  });

  test('picking an FX adds it by pluginId', () => {
    render(<MasterFxDrawer {...drawerProps} />);
    fireEvent.click(screen.getByTestId('master-fx-pick-vst3:proq4'));
    expect(drawerProps.onAddFx).toHaveBeenCalledWith('vst3:proq4');
  });

  test('search filters on name and manufacturer', () => {
    render(<MasterFxDrawer {...drawerProps} />);
    fireEvent.change(screen.getByTestId('master-fx-search'), { target: { value: 'dsoniq' } });
    expect(screen.queryByTestId('master-fx-pick-vst3:proq4')).toBeNull();
    expect(screen.getByTestId('master-fx-pick-vst3:realphones')).toBeTruthy();
  });

  test('an empty search result says so rather than rendering nothing', () => {
    render(<MasterFxDrawer {...drawerProps} />);
    fireEvent.change(screen.getByTestId('master-fx-search'), { target: { value: 'zzzz' } });
    expect(screen.getByText('No matches')).toBeTruthy();
  });

  test('surfaces a failed mutation instead of failing silently', () => {
    render(<MasterFxDrawer {...drawerProps} lastError="Plugin not found: vst3:ghost" />);
    expect(screen.getByTestId('master-fx-error').textContent).toContain('Plugin not found: vst3:ghost');
  });

  test('Refresh triggers a rescan', () => {
    render(<MasterFxDrawer {...drawerProps} />);
    fireEvent.click(screen.getByTestId('master-fx-refresh'));
    expect(drawerProps.onRefreshFx).toHaveBeenCalled();
  });

  test('a single slot is not draggable — there is nothing to reorder', () => {
    render(<MasterFxDrawer {...drawerProps} fx={[FX[0]]} />);
    expect(screen.getByTestId('master-fx-chip-0').getAttribute('draggable')).toBe('false');
  });

  test('dragging one chip onto another reorders the chain', () => {
    render(<MasterFxDrawer {...drawerProps} />);
    const source = screen.getByTestId('master-fx-chip-0');
    const target = screen.getByTestId('master-fx-chip-1');

    fireEvent.dragStart(source, { dataTransfer: { effectAllowed: '', setData: jest.fn() } });
    fireEvent.dragOver(target, { dataTransfer: { dropEffect: '' } });
    fireEvent.drop(target, { dataTransfer: { getData: () => '0' } });

    expect(drawerProps.onMoveFx).toHaveBeenCalledWith(0, 1);
  });
});
