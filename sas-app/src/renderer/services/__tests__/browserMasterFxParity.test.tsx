/**
 * @jest-environment jsdom
 */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { BrowserMasterFxStore } from '../browserMasterFx';
import { MasterFxDrawer } from '../../components/MasterFxDrawer';

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

describe('BrowserMasterFxStore <-> Electron masterMonitor IPC parity', () => {
  it('returns MasterMonitorFxEntry fields (index, pluginId, name, enabled) and updates indices across load/move/remove', () => {
    const store = new BrowserMasterFxStore(makeMemoryStorage());

    const r0 = store.loadFx('web-eq-3band');
    expect(r0.success).toBe(true);
    expect(r0.index).toBe(0);

    const r1 = store.loadFx('web-compressor');
    expect(r1.success).toBe(true);
    expect(r1.index).toBe(1);

    const rInsert = store.loadFx('web-limiter', 1);
    expect(rInsert.success).toBe(true);
    expect(rInsert.index).toBe(1);

    expect(store.listFx().fx.map((e) => ({ index: e.index, pluginId: e.pluginId, enabled: e.enabled }))).toEqual([
      { index: 0, pluginId: 'web-eq-3band', enabled: true },
      { index: 1, pluginId: 'web-limiter', enabled: true },
      { index: 2, pluginId: 'web-compressor', enabled: true },
    ]);

    store.moveFx(2, 0);
    expect(store.listFx().fx.map((e) => ({ index: e.index, pluginId: e.pluginId }))).toEqual([
      { index: 0, pluginId: 'web-compressor' },
      { index: 1, pluginId: 'web-eq-3band' },
      { index: 2, pluginId: 'web-limiter' },
    ]);

    store.removeFx(0);
    expect(store.listFx().fx.map((e) => ({ index: e.index, pluginId: e.pluginId }))).toEqual([
      { index: 0, pluginId: 'web-eq-3band' },
      { index: 1, pluginId: 'web-limiter' },
    ]);
  });

  it('getStatus() and applyPersisted() match Electron masterMonitor shapes for useMasterMonitor.probe()', () => {
    const storage = makeMemoryStorage();
    const store = new BrowserMasterFxStore(storage);

    expect(store.getStatus()).toMatchObject({
      available: true,
      fxCount: 0,
      latencySamples: 0,
    });

    const emptyApplied = store.applyPersisted();
    expect(emptyApplied).toMatchObject({
      success: true,
      available: true,
      restored: 0,
      missing: [],
    });

    const snapApplied = store.applyPersisted({
      version: 1,
      fx: [
        { pluginId: 'web-eq-3band', enabled: true },
        { pluginId: 'missing:vst3', enabled: true },
        { id: 'web-limiter', enabled: false },
      ],
    });
    expect(snapApplied).toMatchObject({
      success: true,
      available: true,
      restored: 2,
      missing: ['missing:vst3'],
    });

    expect(store.getStatus()).toMatchObject({
      available: true,
      fxCount: 2,
      latencySamples: 0,
    });

    // No-arg applyPersisted() must not wipe storage-backed chain
    const reloaded = store.applyPersisted();
    expect(reloaded.restored).toBe(2);
    expect(store.listFx().fx.map((e) => e.pluginId)).toEqual(['web-eq-3band', 'web-limiter']);
  });

  it('MasterFxDrawer renders BrowserMasterFxStore entries and passes numeric indices on bypass/remove', () => {
    const store = new BrowserMasterFxStore(makeMemoryStorage());
    store.loadFx('web-eq-3band');
    store.loadFx('web-limiter');

    const onRemoveFx = jest.fn();
    const onSetFxEnabled = jest.fn();

    render(
      <MasterFxDrawer
        fx={store.listFx().fx}
        availableFx={store.listAvailableFx().fx.map(({ pluginId, name, manufacturer, category }) => ({
          pluginId, name, manufacturer, category, type: 'internal' as const,
        }))}
        fxLoading={false}
        lastError={null}
        onRefreshFx={jest.fn()}
        onAddFx={jest.fn()}
        onRemoveFx={onRemoveFx}
        onMoveFx={jest.fn()}
        onSetFxEnabled={onSetFxEnabled}
        onShowFxEditor={jest.fn()}
      />,
    );

    expect(screen.getByTestId('master-fx-chip-0')).toBeTruthy();
    expect(screen.getByTestId('master-fx-chip-1')).toBeTruthy();

    fireEvent.click(screen.getByTestId('master-fx-bypass-0'));
    expect(onSetFxEnabled).toHaveBeenCalledWith(0, false);

    fireEvent.click(screen.getByTestId('master-fx-remove-1'));
    expect(onRemoveFx).toHaveBeenCalledWith(1);
  });
});
