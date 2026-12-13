/**
 * S-921 (D-726): the queued scene is highlighted ("Queued"), the progress bar stays on the scene that plays.
 * Steve: "I suggest we highlight the target scene that is "queued" but always show the progress bar on the scene that
 * is actually playing".
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { VerticalSceneNavigator } from '../VerticalSceneNavigator';
import type { Scene } from '../../../music-engine/models/LoopProject';

window.IntersectionObserver = jest.fn().mockReturnValue({ observe: jest.fn(), unobserve: jest.fn(), disconnect: jest.fn() });

function scene(id: string, name: string, position: number, bars: number): Scene {
  return {
    id,
    name,
    displayName: name,
    position,
    color: '#3B82F6',
    chordProgression: { key: { tonic: 'F', mode: 'minor' as const }, chords: ['Fm'], barsPerChord: 1, locked: false },
    bars,
    startBar: 0,
    engineFolderId: null,
    collapsed: false,
    createdAt: new Date(),
  };
}

const scenes: Scene[] = [scene('brostep', 'Bro step', 0, 16), scene('fminor', 'f minor', 1, 16), scene('halftime', 'half tim', 2, 8)];

function row(id: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[data-scene-id="${id}"]`);
  if (!el) throw new Error(`no row ${id}`);
  return el;
}

/** The width of a row's progress fill ('' when hidden). */
function fill(id: string): string {
  const track = row(id).querySelector<HTMLElement>('[data-testid="vertical-scene-nav-bar-track"]');
  const bar = track?.querySelector<HTMLElement>('.bg-sas-accent\\/50');
  return bar?.style.width ?? '';
}

function renderNav(props: Partial<React.ComponentProps<typeof VerticalSceneNavigator>>): void {
  render(
    <VerticalSceneNavigator
      scenes={scenes}
      activeSceneId="halftime"
      onSceneSwitch={jest.fn()}
      onSceneCreate={jest.fn()}
      isPlaying
      playbackProgress={0.25}
      {...props}
    />
  );
}

describe('S-921 queued scene in the Scenes list', () => {
  it('while queued: the target is selected + Queued, the progress bar is on the playing scene', () => {
    renderNav({ activeSceneId: 'halftime', playingSceneId: 'fminor', queuedSceneId: 'halftime' });
    expect(row('halftime').className).toContain('queued');
    expect(row('halftime').className).toContain('active');
    expect(row('halftime').dataset.queued).toBe('true');
    expect(row('halftime').title).toContain('queued');
    expect(screen.getAllByTestId('vertical-scene-nav-queued-label')).toHaveLength(1);
    expect(row('halftime').querySelector('[data-testid="vertical-scene-nav-queued-label"]')?.textContent).toBe('Queued');
    expect(fill('fminor')).toBe('25%');
    expect(fill('halftime')).toBe('0%');
    expect(row('fminor').dataset.playing).toBe('true');
    expect(row('fminor').className).not.toContain('queued');
  });

  it('after the hand-over: no Queued label, the progress bar moves to the new scene', () => {
    renderNav({ activeSceneId: 'halftime', playingSceneId: 'halftime', queuedSceneId: null, playbackProgress: 1 / 8 });
    expect(screen.queryByTestId('vertical-scene-nav-queued-label')).toBeNull();
    expect(row('halftime').className).not.toContain('queued');
    expect(fill('halftime')).toBe('12.5%');
    expect(fill('fminor')).toBe('0%');
  });

  it('each row draws its own length: the playing 16-bar row has 15 markers, the queued 8-bar row 7', () => {
    renderNav({ activeSceneId: 'halftime', playingSceneId: 'fminor', queuedSceneId: 'halftime' });
    const markers = (id: string): number =>
      row(id).querySelectorAll('[data-testid="vertical-scene-nav-bar-track"] .w-\\[1px\\]').length;
    expect(markers('fminor')).toBe(15);
    expect(markers('halftime')).toBe(7);
  });

  it('stopped: nothing is queued and the progress bar is on the selection', () => {
    renderNav({ isPlaying: false, activeSceneId: 'halftime', playingSceneId: null, queuedSceneId: 'halftime' });
    expect(screen.queryByTestId('vertical-scene-nav-queued-label')).toBeNull();
    expect(row('halftime').dataset.queued).toBe('false');
    expect(fill('halftime')).toBe('25%');
  });

  it('without the queue state (an older main process) the selection keeps the progress bar', () => {
    renderNav({ activeSceneId: 'fminor' });
    expect(fill('fminor')).toBe('25%');
    expect(screen.queryByTestId('vertical-scene-nav-queued-label')).toBeNull();
  });
});
