import { describe, it, expect, jest } from '@jest/globals';
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { BrowserMasterFxStore } from '../../services/browserMasterFx';
import type { StorageLike } from '../../services/browserProjectPersistence';
import type { InstrumentDescriptor } from '../../../shared/types/plugin-sdk.types';
import { MasterFxDrawer } from '../MasterFxDrawer';

class MemoryStorage implements StorageLike {
  private map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

describe('BrowserMasterFx descriptors & MasterFxDrawer undefined-type regression', () => {
  it('emits complete InstrumentDescriptor fields from BrowserMasterFxStore.listAvailableFx()', () => {
    const store = new BrowserMasterFxStore(new MemoryStorage());
    const { available, fx } = store.listAvailableFx();
    expect(available).toBe(true);
    expect(fx.length).toBeGreaterThanOrEqual(4);
    for (const item of fx) {
      expect(typeof item.pluginId).toBe('string');
      expect(item.pluginId).toBe(item.id);
      expect(typeof item.name).toBe('string');
      expect(item.manufacturer).toBe('Built in');
      expect(item.type).toBe('internal');
    }

    const onAddFx = jest.fn();
    render(
      <MasterFxDrawer
        fx={[]}
        availableFx={fx as unknown as InstrumentDescriptor[]}
        fxLoading={false}
        lastError={null}
        onRefreshFx={jest.fn()}
        onAddFx={onAddFx}
        onRemoveFx={jest.fn()}
        onMoveFx={jest.fn()}
        onSetFxEnabled={jest.fn()}
        onShowFxEditor={jest.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('master-fx-pick-web-equalizer'));
    expect(onAddFx).toHaveBeenCalledWith('web-equalizer');
  });

  it('renders and filters minimal candidates with missing type/manufacturer without crashing', () => {
    const minimalCandidate = {
      pluginId: 'minimal-fx',
      name: 'Minimal FX',
    } as unknown as InstrumentDescriptor;

    render(
      <MasterFxDrawer
        fx={[]}
        availableFx={[minimalCandidate]}
        fxLoading={false}
        lastError={null}
        onRefreshFx={jest.fn()}
        onAddFx={jest.fn()}
        onRemoveFx={jest.fn()}
        onMoveFx={jest.fn()}
        onSetFxEnabled={jest.fn()}
        onShowFxEditor={jest.fn()}
      />,
    );

    const pick = screen.getByTestId('master-fx-pick-minimal-fx');
    expect(pick).toBeTruthy();
    expect(pick.getAttribute('title')).toContain('(FX)');

    const search = screen.getByTestId('master-fx-search');
    fireEvent.change(search, { target: { value: 'minimal' } });
    expect(screen.getByTestId('master-fx-pick-minimal-fx')).toBeTruthy();
  });
});
