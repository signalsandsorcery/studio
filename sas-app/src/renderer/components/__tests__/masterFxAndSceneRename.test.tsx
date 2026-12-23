import { describe, it, expect, jest } from '@jest/globals';
jest.mock('@signalsandsorcery/plugin-sdk', () => ({ ConfirmDialog: () => null }), { virtual: true });
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { VerticalSceneNavigator } from '../VerticalSceneNavigator';
import { MasterFxDrawer } from '../MasterFxDrawer';

describe('VerticalSceneNavigator inline rename & MasterFxDrawer 390px bounds', () => {
  const baseScene = {
    id: 'scene-1',
    engineFolderId: null,
    collapsed: false,
    name: 'Scene 1',
    displayName: 'Verse',
    bars: 4,
    timeSignature: '4/4',
    position: 0,
    color: '#3B82F6',
    startBar: 1,
    chordProgression: {
      key: { tonic: 'C', mode: 'major' as const },
      chords: ['C:maj', 'A:min', 'F:maj', 'G:maj'],
      barsPerChord: 1,
      locked: false,
      seed: 1,
    },
    tracks: [],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };

  it('discards inline scene rename on Escape and commits on Enter / blur', () => {
    const onSceneDisplayNameChange = jest.fn();
    render(
      <VerticalSceneNavigator
        scenes={[baseScene]}
        activeSceneId="scene-1"
        onSceneSwitch={jest.fn()}
        onSceneCreate={jest.fn()}
        onSceneDisplayNameChange={onSceneDisplayNameChange}
      />,
    );

    const input = screen.getByPlaceholderText('Scene Name') as HTMLInputElement;
    expect(input.value).toBe('Verse');

    // Type draft then press Escape -> must NOT call onSceneDisplayNameChange
    fireEvent.change(input, { target: { value: 'Cancelled Draft' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.blur(input);
    expect(onSceneDisplayNameChange).not.toHaveBeenCalled();

    // Type new name then press Enter -> blurs and commits
    fireEvent.change(input, { target: { value: 'Chorus' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);
    expect(onSceneDisplayNameChange).toHaveBeenCalledWith('scene-1', 'Chorus');
  });

  it('renders MasterFxDrawer with min-w-0 search input and 2-col mobile / 3-col desktop grid', () => {
    render(
      <MasterFxDrawer
        fx={[]}
        availableFx={[
          {
            pluginId: 'web-eq-3band',
            name: '3-Band EQ',
            manufacturer: 'Web Studio',
            type: 'Internal',
            category: 'fx',
          } as never,
        ]}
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

    const search = screen.getByTestId('master-fx-search');
    expect(search.className).toContain('min-w-0');
    expect(search.className).toContain('text-base sm:text-xs');

    const pick = screen.getByTestId('master-fx-pick-web-eq-3band');
    expect(pick.parentElement?.className).toContain('grid-cols-2 sm:grid-cols-3');
  });
});
