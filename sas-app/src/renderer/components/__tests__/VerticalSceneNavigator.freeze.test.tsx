/**
 * @jest-environment jsdom
 *
 * Scene-header ❄ freeze control (deep-freeze-and-export.md §9) — the
 * scene-side surface of "one primitive, two surfaces". Verifies:
 *  - the control renders only when aggregates + callback are provided and
 *    the scene has freezable tracks (transition scenes report zero and get
 *    no control),
 *  - the n/m count chip appears once anything is frozen,
 *  - clicking freezes when partial and UNfreezes when everything is frozen,
 *  - the busy scene's control is disabled.
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, jest } from '@jest/globals';
import { VerticalSceneNavigator } from '../VerticalSceneNavigator';
import type { Scene } from '../../../music-engine/models/LoopProject';

function mkScene(id: string, name: string): Scene {
  return {
    id,
    name,
    position: 0,
    color: '#3B82F6',
    chordProgression: {
      key: { tonic: 'C', mode: 'minor' },
      chords: [],
      barsPerChord: 1,
      locked: false,
    },
    bars: 4,
    startBar: 0,
  } as unknown as Scene;
}

function renderNav(opts: {
  states?: Record<string, { frozen: number; freezable: number }>;
  onSceneFreeze?: (sceneId: string, unfreeze: boolean) => void;
  freezingSceneId?: string | null;
}): void {
  render(
    <VerticalSceneNavigator
      scenes={[mkScene('s1', 'verse'), mkScene('s2', 'chorus')]}
      activeSceneId="s1"
      onSceneSwitch={() => {}}
      onSceneCreate={() => {}}
      sceneFreezeStates={opts.states}
      onSceneFreeze={opts.onSceneFreeze}
      freezingSceneId={opts.freezingSceneId}
      testIdPrefix="nav"
    />
  );
}

describe('VerticalSceneNavigator — scene freeze control', () => {
  it('renders the ❄ control only for scenes with freezable tracks', () => {
    renderNav({
      states: { s1: { frozen: 0, freezable: 3 } }, // s2 absent (e.g. transition or empty)
      onSceneFreeze: jest.fn(),
    });
    expect(screen.getByTestId('nav-freeze-btn-s1')).toBeDefined();
    expect(screen.queryByTestId('nav-freeze-btn-s2')).toBeNull();
    // No count chip while nothing is frozen.
    expect(screen.queryByTestId('nav-freeze-count-s1')).toBeNull();
  });

  it('renders nothing without the callback (right deck)', () => {
    renderNav({ states: { s1: { frozen: 1, freezable: 3 } } });
    expect(screen.queryByTestId('nav-freeze-btn-s1')).toBeNull();
  });

  it('shows n/m once frozen and freezes on click while partial', () => {
    const onSceneFreeze = jest.fn();
    renderNav({ states: { s1: { frozen: 1, freezable: 3 } }, onSceneFreeze });

    expect(screen.getByTestId('nav-freeze-count-s1').textContent).toBe('1/3');
    fireEvent.click(screen.getByTestId('nav-freeze-btn-s1'));
    expect(onSceneFreeze).toHaveBeenCalledWith('s1', false); // freeze the rest
  });

  it('flips to unfreeze when every freezable track is frozen', () => {
    const onSceneFreeze = jest.fn();
    renderNav({ states: { s1: { frozen: 3, freezable: 3 } }, onSceneFreeze });

    fireEvent.click(screen.getByTestId('nav-freeze-btn-s1'));
    expect(onSceneFreeze).toHaveBeenCalledWith('s1', true);
  });

  it('disables the busy scene’s control', () => {
    const onSceneFreeze = jest.fn();
    renderNav({
      states: { s1: { frozen: 0, freezable: 2 } },
      onSceneFreeze,
      freezingSceneId: 's1',
    });
    const btn = screen.getByTestId('nav-freeze-btn-s1') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(onSceneFreeze).not.toHaveBeenCalled();
  });
});
