/**
 * S-925 (d): after a fresh open (saved scene A, Play with no `sceneActivated`), a click on B shows the Queued pill on B
 * and keeps the progress bar on A. The props are the main process's tracker snapshot for that sequence (the same
 * fields LoopWorkstation passes: playingSceneId, queuedSceneId), so the pill depends on the tracker naming A.
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { VerticalSceneNavigator } from '../VerticalSceneNavigator';
import type { Scene } from '../../../music-engine/models/LoopProject';
import { feedSceneQueueEvent, getSceneQueueTracker } from '../../../main/services/scene-queue-state';

const LENGTHS: Record<string, number> = { brostep: 16, halftime: 8, fminor: 16 };
let mockDocActive: string | null = null;
jest.mock('../../../main/services/core-document-runtime', () => ({
  activeCoreDocument: (): unknown => ({ doc: { project: {}, session: { decks: { 'loop-a': { activeSceneId: mockDocActive, muted: false } } } } }),
}));
jest.mock('../../../main/services/core-document', () => ({
  findCoreScene: (_p: unknown, id: string): unknown =>
    LENGTHS[id] ? { deckId: 'loop-a', scene: { id, lengthBars: LENGTHS[id], meter: { num: 4, den: 4 } } } : null,
}));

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

describe('S-925 Queued pill after a fresh open', () => {
  it('open (saved Bro step), Play, click half tim: half tim is Queued, Bro step keeps the progress bar', () => {
    const t = getSceneQueueTracker();
    const push = (eventName: string, params: Record<string, unknown> = {}): void =>
      feedSceneQueueEvent(t, { eventName, params }, async () => 0, 50);
    mockDocActive = 'brostep';
    push('projectLoaded');
    push('deckStateChanged', { deckId: 'loop-a', property: 'playing', value: true });
    push('sceneActivated', { sceneId: 'halftime' });
    const s = t.snapshot();
    render(
      <VerticalSceneNavigator
        scenes={scenes}
        activeSceneId={s.activeSceneId}
        onSceneSwitch={jest.fn()}
        onSceneCreate={jest.fn()}
        isPlaying
        playbackProgress={0.25}
        playingSceneId={s.playingSceneId}
        queuedSceneId={s.queuedSceneId}
      />
    );
    expect(row('halftime').dataset.queued).toBe('true');
    expect(row('halftime').querySelector('[data-testid="vertical-scene-nav-queued-label"]')?.textContent).toBe('Queued');
    expect(screen.getAllByTestId('vertical-scene-nav-queued-label')).toHaveLength(1);
    expect(row('brostep').dataset.playing).toBe('true');
    expect(row('halftime').dataset.playing).toBe('false');
    push('deckStateChanged', { deckId: 'loop-a', property: 'playing', value: false });
  });
});
