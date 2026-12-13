/**
 * Unit tests for CreateTransitionModal (transition-as-scene, Migration 073).
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CreateTransitionModal } from '../CreateTransitionModal';
import type { Scene } from '../../../music-engine/models/LoopProject';

const scene = (id: string, name: string, tonic: string, mode: 'major' | 'minor'): Scene => ({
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
});

const SCENES: Scene[] = [
  scene('scene-1', 'Intro', 'C', 'major'),
  scene('scene-2', 'Verse', 'A', 'minor'),
  scene('scene-3', 'Chorus', 'F#', 'major'),
];

function setup(overrides: Partial<React.ComponentProps<typeof CreateTransitionModal>> = {}) {
  const props = {
    open: true,
    scenes: SCENES,
    defaultBarLength: 4,
    onClose: jest.fn(),
    onCreate: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  render(<CreateTransitionModal {...props} />);
  return props;
}

describe('CreateTransitionModal', () => {
  it('renders nothing when closed', () => {
    const { container } = render(
      <CreateTransitionModal open={false} scenes={SCENES} defaultBarLength={4} onClose={jest.fn()} onCreate={jest.fn()} />
    );
    expect(container.firstChild).toBeNull();
  });

  it('populates both selects from scenes', () => {
    setup();
    const source = screen.getByTestId('create-transition-modal-source-select') as HTMLSelectElement;
    const target = screen.getByTestId('create-transition-modal-target-select') as HTMLSelectElement;
    expect(source.querySelectorAll('option')).toHaveLength(3);
    expect(target.querySelectorAll('option')).toHaveLength(3);
  });

  it('defaults the bar length to defaultBarLength and updates on click', () => {
    setup({ defaultBarLength: 8 });
    expect(screen.getByTestId('create-transition-modal-bars-option-8').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('create-transition-modal-length-note').textContent).toContain('8 bars');

    fireEvent.click(screen.getByTestId('create-transition-modal-bars-option-2'));
    expect(screen.getByTestId('create-transition-modal-bars-option-2').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('create-transition-modal-length-note').textContent).toContain('2 bars');
  });

  it('shows the target scene key and updates when the target changes', () => {
    setup();
    // Default target = second scene (A minor).
    expect(screen.getByTestId('create-transition-modal-target-key').textContent).toContain('A minor');

    fireEvent.change(screen.getByTestId('create-transition-modal-target-select'), { target: { value: 'scene-3' } });
    expect(screen.getByTestId('create-transition-modal-target-key').textContent).toContain('F# major');
  });

  it('shows a key-compatibility hint', () => {
    setup();
    // Intro (C major) → Verse (A minor) are relative keys.
    expect(screen.getByTestId('create-transition-modal-compat-hint').textContent).toContain('Relative keys');
  });

  it('allows a self-transition (source === target)', async () => {
    const props = setup();
    fireEvent.change(screen.getByTestId('create-transition-modal-target-select'), { target: { value: 'scene-1' } });
    fireEvent.click(screen.getByTestId('create-transition-modal-create-btn'));
    await waitFor(() => expect(props.onCreate).toHaveBeenCalledWith('scene-1', 'scene-1', 4));
  });

  it('calls onCreate with the selected source, target, and bar length', async () => {
    const props = setup();
    fireEvent.change(screen.getByTestId('create-transition-modal-source-select'), { target: { value: 'scene-2' } });
    fireEvent.change(screen.getByTestId('create-transition-modal-target-select'), { target: { value: 'scene-3' } });
    fireEvent.click(screen.getByTestId('create-transition-modal-bars-option-8'));
    fireEvent.click(screen.getByTestId('create-transition-modal-create-btn'));
    await waitFor(() => expect(props.onCreate).toHaveBeenCalledWith('scene-2', 'scene-3', 8));
    await waitFor(() => expect(props.onClose).toHaveBeenCalled());
  });

  it('shows a loading state while creating', async () => {
    let resolve!: () => void;
    const onCreate = jest.fn().mockReturnValue(new Promise<void>((r) => { resolve = r; }));
    setup({ onCreate });
    fireEvent.click(screen.getByTestId('create-transition-modal-create-btn'));
    expect(await screen.findByText('Generating…')).toBeTruthy();
    resolve();
  });

  it('surfaces an error and keeps the modal open on failure', async () => {
    const onCreate = jest.fn().mockRejectedValue(new Error('boom'));
    const props = setup({ onCreate });
    fireEvent.click(screen.getByTestId('create-transition-modal-create-btn'));
    expect((await screen.findByTestId('create-transition-modal-error')).textContent).toContain('boom');
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('Cancel calls onClose', () => {
    const props = setup();
    fireEvent.click(screen.getByTestId('create-transition-modal-cancel-btn'));
    expect(props.onClose).toHaveBeenCalled();
  });
});
