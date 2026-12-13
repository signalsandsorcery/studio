/**
 * @jest-environment jsdom
 *
 * S-157 (Steve, D-067): the scene ❄ button follows the toggle rule — n<m freezes the rest, m/m
 * unfreezes all; while its batch runs it shows "n/m…", is disabled and a click does nothing (never
 * the reversed operation); while ANOTHER scene's batch runs it is disabled too; and a freeze pass
 * that changed nothing because tracks refused makes the next click unfreeze.
 */
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, jest, beforeEach } from '@jest/globals';

import { VerticalSceneNavigator } from '../VerticalSceneNavigator';
import type { Scene } from '../../../music-engine/models/LoopProject';
import { beginFreezeBatch, endFreezeBatch, resetFreezeToggleForTests } from '../../utils/freeze-toggle';

const mkScene = (id: string, name: string): Scene =>
  ({ id, name, position: 0, color: '#3B82F6', chordProgression: { key: { tonic: 'C', mode: 'minor' }, chords: [], barsPerChord: 1, locked: false }, bars: 4, startBar: 0 }) as unknown as Scene;

function renderNav(states: Record<string, { frozen: number; freezable: number }>, freezingSceneId: string | null, onSceneFreeze: (id: string, unfreeze: boolean) => void): void {
  render(
    <VerticalSceneNavigator
      scenes={[mkScene('s1', 'verse'), mkScene('s2', 'chorus')]}
      activeSceneId="s1"
      onSceneSwitch={() => {}}
      onSceneCreate={() => {}}
      sceneFreezeStates={states}
      onSceneFreeze={onSceneFreeze}
      freezingSceneId={freezingSceneId}
      testIdPrefix="nav"
    />
  );
}

beforeEach(() => resetFreezeToggleForTests());

describe('S-157: the scene ❄ toggle', () => {
  it('10/10 → a click unfreezes all; 3/10 → a click freezes the rest', () => {
    const onSceneFreeze = jest.fn();
    renderNav({ s1: { frozen: 10, freezable: 10 }, s2: { frozen: 3, freezable: 10 } }, null, onSceneFreeze);
    fireEvent.click(screen.getByTestId('nav-freeze-btn-s1'));
    fireEvent.click(screen.getByTestId('nav-freeze-btn-s2'));
    expect(onSceneFreeze.mock.calls).toEqual([['s1', true], ['s2', false]]);
  });

  it('while its batch runs: "Freezing 3/10…", disabled, a click does nothing', () => {
    const onSceneFreeze = jest.fn();
    beginFreezeBatch('s1', 'freeze');
    renderNav({ s1: { frozen: 3, freezable: 10 } }, 's1', onSceneFreeze);
    const btn = screen.getByTestId('nav-freeze-btn-s1') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('aria-label')).toBe('Freezing 3/10…');
    expect(screen.getByTestId('nav-freeze-count-s1').textContent).toBe('3/10…');
    fireEvent.click(btn);
    expect(onSceneFreeze).not.toHaveBeenCalled();
  });

  it('while ANOTHER scene\'s batch runs: disabled, says so — never a queued or reversed operation', () => {
    const onSceneFreeze = jest.fn();
    beginFreezeBatch('s1', 'unfreeze');
    renderNav({ s1: { frozen: 4, freezable: 10 }, s2: { frozen: 10, freezable: 10 } }, 's1', onSceneFreeze);
    const other = screen.getByTestId('nav-freeze-btn-s2') as HTMLButtonElement;
    expect(other.disabled).toBe(true);
    expect(other.title).toContain('Another freeze is running');
    fireEvent.click(other);
    expect(onSceneFreeze).not.toHaveBeenCalled();
  });

  it('a freeze pass that changed nothing (tracks refused): the next click unfreezes — the button is never trapped at n<m', () => {
    const onSceneFreeze = jest.fn();
    endFreezeBatch('s1', { direction: 'freeze', done: 0, failed: 2 });
    renderNav({ s1: { frozen: 8, freezable: 10 } }, null, onSceneFreeze);
    const btn = screen.getByTestId('nav-freeze-btn-s1');
    expect(btn.title).toContain('could not be frozen');
    fireEvent.click(btn);
    expect(onSceneFreeze).toHaveBeenCalledWith('s1', true);
  });
});
