/**
 * VerticalSceneNavigator — per-scene meter badge (Migration 078, P7).
 *
 * A small pill with the meter string appears ONLY on non-4/4 scenes, so
 * existing all-4/4 projects render byte-identically (no badge). Legacy
 * behavior stays pinned by VerticalSceneNavigator.test.tsx (unchanged).
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { VerticalSceneNavigator } from '../VerticalSceneNavigator';
import type { Scene } from '../../../music-engine/models/LoopProject';

// Mock IntersectionObserver (same shim as the main navigator suite).
const mockIntersectionObserver = jest.fn();
mockIntersectionObserver.mockReturnValue({
  observe: jest.fn(),
  unobserve: jest.fn(),
  disconnect: jest.fn(),
});
window.IntersectionObserver = mockIntersectionObserver;

const makeScene = (
  id: string,
  name: string,
  position: number,
  timeSignature?: string
): Scene => ({
  id,
  name,
  displayName: name,
  position,
  color: '#3B82F6',
  chordProgression: {
    key: { tonic: 'C', mode: 'major' as const },
    chords: ['C', 'F', 'G', 'C'],
    barsPerChord: 1,
    locked: false,
  },
  bars: 4,
  startBar: 0,
  engineFolderId: null,
  collapsed: false,
  createdAt: new Date(),
  ...(timeSignature ? { timeSignature } : {}),
});

function setup(scenes: Scene[]): void {
  render(
    <VerticalSceneNavigator
      scenes={scenes}
      activeSceneId={null}
      onSceneSwitch={jest.fn()}
      onSceneCreate={jest.fn()}
    />
  );
}

describe('VerticalSceneNavigator — meter badge', () => {
  it('shows a badge with the meter string for a 3/4 scene', () => {
    setup([makeScene('s1', 'Waltz', 0, '3/4')]);
    const badge = screen.getByTestId('vertical-scene-nav-meter-badge');
    expect(badge.textContent).toBe('3/4');
    expect(badge.getAttribute('title')).toContain('3/4');
  });

  it('shows no badge for an explicit 4/4 scene', () => {
    setup([makeScene('s1', 'Straight', 0, '4/4')]);
    expect(screen.queryByTestId('vertical-scene-nav-meter-badge')).toBeNull();
  });

  it('shows no badge for a legacy scene without a stored meter (implicit 4/4)', () => {
    setup([makeScene('s1', 'Legacy', 0)]);
    expect(screen.queryByTestId('vertical-scene-nav-meter-badge')).toBeNull();
  });

  it('badges only the non-4/4 scenes in a mixed project', () => {
    setup([
      makeScene('s1', 'Straight', 0),
      makeScene('s2', 'Waltz', 1, '3/4'),
      makeScene('s3', 'Jig', 2, '6/8'),
      makeScene('s4', 'Explicit', 3, '4/4'),
    ]);
    const badges = screen.getAllByTestId('vertical-scene-nav-meter-badge');
    expect(badges.map((b) => b.textContent)).toEqual(['3/4', '6/8']);
  });
});
