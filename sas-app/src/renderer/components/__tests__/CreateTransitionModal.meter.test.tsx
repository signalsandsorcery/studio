/**
 * CreateTransitionModal — target-scene meter display (Migration 078, P7).
 *
 * A transition inherits the TARGET scene's key AND time signature; the modal
 * shows the concrete meter read-only (no picker). Legacy behavior stays
 * pinned by CreateTransitionModal.test.tsx (unchanged).
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { CreateTransitionModal } from '../CreateTransitionModal';
import { ALLOWED_SCENE_BARS } from '../../../music-engine/services/transition-bars';
import type { Scene } from '../../../music-engine/models/LoopProject';

const scene = (
  id: string,
  name: string,
  tonic: string,
  mode: 'major' | 'minor',
  timeSignature?: string
): Scene => ({
  id,
  name,
  displayName: name,
  position: 0,
  color: '#3B82F6',
  chordProgression: { key: { tonic, mode }, chords: [], barsPerChord: 1, locked: false },
  bars: 4,
  startBar: 0,
  engineFolderId: null,
  collapsed: false,
  createdAt: new Date(),
  ...(timeSignature ? { timeSignature } : {}),
});

const SCENES: Scene[] = [
  scene('scene-1', 'Intro', 'C', 'major'), // no meter field → implicit 4/4
  scene('scene-2', 'Waltz', 'A', 'minor', '3/4'),
  scene('scene-3', 'Jig', 'F#', 'major', '6/8'),
];

function setup(): void {
  render(
    <CreateTransitionModal
      open={true}
      scenes={SCENES}
      defaultBarLength={4}
      onClose={jest.fn()}
      onCreate={jest.fn().mockResolvedValue(undefined)}
    />
  );
}

describe('CreateTransitionModal — target meter', () => {
  it("shows the target scene's concrete meter next to the key", () => {
    setup();
    // Default target = second scene (Waltz, 3/4).
    expect(screen.getByTestId('create-transition-modal-target-meter').textContent).toBe('3/4');
    // The hint names both inherited properties.
    expect(screen.getByTestId('create-transition-modal-target-key').textContent).toContain(
      "takes the target scene's key and time signature"
    );
  });

  it('updates the meter when the target changes', () => {
    setup();
    fireEvent.change(screen.getByTestId('create-transition-modal-target-select'), {
      target: { value: 'scene-3' },
    });
    expect(screen.getByTestId('create-transition-modal-target-meter').textContent).toBe('6/8');
  });

  it("shows 4/4 for a legacy scene without a stored meter", () => {
    setup();
    fireEvent.change(screen.getByTestId('create-transition-modal-target-select'), {
      target: { value: 'scene-1' },
    });
    expect(screen.getByTestId('create-transition-modal-target-meter').textContent).toBe('4/4');
  });

  it('renders the bar options from the canonical ALLOWED_SCENE_BARS list', () => {
    setup();
    for (const b of ALLOWED_SCENE_BARS) {
      expect(screen.getByTestId(`create-transition-modal-bars-option-${b}`)).toBeTruthy();
    }
    expect(screen.getByTestId('create-transition-modal-bars').children).toHaveLength(
      ALLOWED_SCENE_BARS.length
    );
  });
});
