/**
 * @jest-environment jsdom
 *
 * S-158: the scene ❄ says its way out on its face — after a freeze pass that left a track live
 * because it refused, the button reads "Unfreeze all (1 track can't freeze)" and a click unfreezes.
 */
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, jest, beforeEach } from '@jest/globals';

import { VerticalSceneNavigator } from '../VerticalSceneNavigator';
import type { Scene } from '../../../music-engine/models/LoopProject';
import { endFreezeBatch, resetFreezeToggleForTests } from '../../utils/freeze-toggle';

const mkScene = (id: string, name: string): Scene =>
  ({ id, name, position: 0, color: '#3B82F6', chordProgression: { key: { tonic: 'F', mode: 'minor' }, chords: [], barsPerChord: 1, locked: false }, bars: 4, startBar: 0 }) as unknown as Scene;

function renderNav(states: Record<string, { frozen: number; freezable: number }>, onSceneFreeze: (id: string, unfreeze: boolean) => void): void {
  render(
    <VerticalSceneNavigator
      scenes={[mkScene('fminor', 'f minor'), mkScene('drop', 'drop')]}
      activeSceneId="fminor"
      onSceneSwitch={() => {}}
      onSceneCreate={() => {}}
      sceneFreezeStates={states}
      onSceneFreeze={onSceneFreeze}
      freezingSceneId={null}
      testIdPrefix="nav"
    />
  );
}

beforeEach(() => resetFreezeToggleForTests());

describe('S-158: the scene ❄ when a track cannot freeze', () => {
  it('stuck: the face reads the way out and a click unfreezes the scene', () => {
    const onSceneFreeze = jest.fn();
    endFreezeBatch('fminor', { direction: 'freeze', done: 0, failed: 1 });
    renderNav({ fminor: { frozen: 3, freezable: 4 }, drop: { frozen: 2, freezable: 5 } }, onSceneFreeze);
    expect(screen.getByTestId('nav-freeze-stuck-fminor').textContent).toBe("Unfreeze all (1 track can't freeze)");
    expect(screen.queryByTestId('nav-freeze-stuck-drop')).toBeNull();
    fireEvent.click(screen.getByTestId('nav-freeze-btn-fminor'));
    expect(onSceneFreeze).toHaveBeenCalledWith('fminor', true);
  });

  it('two refusals: "2 tracks"', () => {
    endFreezeBatch('fminor', { direction: 'freeze', done: 1, failed: 2 });
    renderNav({ fminor: { frozen: 2, freezable: 4 } }, jest.fn());
    expect(screen.getByTestId('nav-freeze-stuck-fminor').textContent).toBe("Unfreeze all (2 tracks can't freeze)");
  });
});

describe('S-158: stuck belongs to the track set it was measured on', () => {
  it('a track added since (freezable changed): n<m freezes the rest again — no stale "Unfreeze all"', () => {
    const onSceneFreeze = jest.fn();
    endFreezeBatch('fminor', { direction: 'freeze', done: 0, failed: 1 }, 4);
    renderNav({ fminor: { frozen: 3, freezable: 5 } }, onSceneFreeze);
    expect(screen.queryByTestId('nav-freeze-stuck-fminor')).toBeNull();
    fireEvent.click(screen.getByTestId('nav-freeze-btn-fminor'));
    expect(onSceneFreeze).toHaveBeenCalledWith('fminor', false);
  });

  it('the same track set: still stuck', () => {
    endFreezeBatch('fminor', { direction: 'freeze', done: 0, failed: 1 }, 4);
    renderNav({ fminor: { frozen: 3, freezable: 4 } }, jest.fn());
    expect(screen.getByTestId('nav-freeze-stuck-fminor')).not.toBeNull();
  });
});
