/**
 * Unit tests for VerticalSceneNavigator component
 *
 * Tests the vertical scene navigator with:
 * - Scene rendering (vertical layout)
 * - Active scene highlighting
 * - Scene selection on click (not scroll)
 * - Add/delete scene buttons
 * - Pending scene indicator
 * - Keyboard accessibility
 */

import React from 'react';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { VerticalSceneNavigator } from '../VerticalSceneNavigator';
import { Scene } from '../../../music-engine/models/LoopProject';

// Mock IntersectionObserver
const mockIntersectionObserver = jest.fn();
mockIntersectionObserver.mockReturnValue({
  observe: jest.fn(),
  unobserve: jest.fn(),
  disconnect: jest.fn(),
});
window.IntersectionObserver = mockIntersectionObserver;

describe('VerticalSceneNavigator', () => {
  // Sample scenes for testing
  const mockScenes: Scene[] = [
    {
      id: 'scene-1',
      name: 'Intro',
      displayName: 'Intro',
      position: 0,
      color: '#3B82F6',
      chordProgression: {
        key: { tonic: 'C', mode: 'major' as const },
        chords: ['C', 'Am', 'F', 'G'],
        barsPerChord: 1,
        locked: false,
      },
      bars: 4,
      startBar: 0,
      engineFolderId: null,
      collapsed: false,
      createdAt: new Date(),
    },
    {
      id: 'scene-2',
      name: 'Verse',
      displayName: 'Verse',
      position: 1,
      color: '#10B981',
      chordProgression: {
        key: { tonic: 'G', mode: 'minor' as const },
        chords: ['Gm', 'Bb', 'Eb', 'F'],
        barsPerChord: 1,
        locked: false,
      },
      bars: 8,
      startBar: 4,
      engineFolderId: null,
      collapsed: false,
      createdAt: new Date(),
    },
    {
      id: 'scene-3',
      name: 'Chorus',
      displayName: 'Chorus',
      position: 2,
      color: '#F59E0B',
      chordProgression: {
        key: { tonic: 'D', mode: 'major' as const },
        chords: ['D', 'G', 'A', 'Bm'],
        barsPerChord: 1,
        locked: false,
      },
      bars: 8,
      startBar: 12,
      engineFolderId: null,
      collapsed: false,
      createdAt: new Date(),
    },
  ];

  const defaultProps = {
    scenes: mockScenes,
    activeSceneId: 'scene-1',
    onSceneSwitch: jest.fn(),
    onSceneCreate: jest.fn(),
    onSceneDelete: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('Rendering', () => {
    it('should render the navigator container', () => {
      render(<VerticalSceneNavigator {...defaultProps} />);
      expect(screen.getByTestId('vertical-scene-nav')).toBeTruthy();
    });

    it('should render all scenes', () => {
      render(<VerticalSceneNavigator {...defaultProps} />);
      const sceneItems = screen.getAllByTestId('vertical-scene-nav-scene');
      expect(sceneItems.length).toBe(3);
    });

    it('should render scene names in input fields', () => {
      render(<VerticalSceneNavigator {...defaultProps} />);
      // Scene names are now displayed in editable input fields
      expect(screen.getByDisplayValue('Intro')).toBeTruthy();
      expect(screen.getByDisplayValue('Verse')).toBeTruthy();
      expect(screen.getByDisplayValue('Chorus')).toBeTruthy();
    });

    it('should render scene key and bar info', () => {
      render(<VerticalSceneNavigator {...defaultProps} />);
      expect(screen.getByText(/C major/)).toBeTruthy();
      expect(screen.getByText(/4 bars/)).toBeTruthy();
    });

    it('should render add scene button', () => {
      render(<VerticalSceneNavigator {...defaultProps} />);
      expect(screen.getByTestId('vertical-scene-nav-add-btn')).toBeTruthy();
      expect(screen.getByText('Add Scene')).toBeTruthy();
    });

    it('should render scenes sorted by position', () => {
      const unsortedScenes = [...mockScenes].reverse();
      render(<VerticalSceneNavigator {...defaultProps} scenes={unsortedScenes} />);

      const sceneItems = screen.getAllByTestId('vertical-scene-nav-scene');
      // First item should have title containing "Intro" (position 0)
      expect(sceneItems[0].getAttribute('title')).toContain('Intro');
      // Last item should have title containing "Chorus" (position 2)
      expect(sceneItems[2].getAttribute('title')).toContain('Chorus');
    });
  });

  describe('Active scene highlighting', () => {
    it('should apply active class to selected scene', () => {
      render(<VerticalSceneNavigator {...defaultProps} activeSceneId="scene-2" />);
      const sceneItems = screen.getAllByTestId('vertical-scene-nav-scene');

      // Scene 2 (Verse) should have active class
      expect(sceneItems[1].className).toContain('active');

      // Other scenes should not have active class
      expect(sceneItems[0].className).not.toContain('active');
      expect(sceneItems[2].className).not.toContain('active');
    });

    it('should highlight scene name with accent color when active', () => {
      render(<VerticalSceneNavigator {...defaultProps} activeSceneId="scene-1" />);
      // Scene name is now in an editable input field
      const introName = screen.getByDisplayValue('Intro');
      expect(introName.className).toContain('text-sas-accent');
    });

    it('should have aria-selected=true for active scene', () => {
      render(<VerticalSceneNavigator {...defaultProps} activeSceneId="scene-2" />);
      const sceneItems = screen.getAllByTestId('vertical-scene-nav-scene');
      expect(sceneItems[1].getAttribute('aria-selected')).toBe('true');
    });

    it('should have aria-selected=false for inactive scenes', () => {
      render(<VerticalSceneNavigator {...defaultProps} activeSceneId="scene-2" />);
      const sceneItems = screen.getAllByTestId('vertical-scene-nav-scene');
      expect(sceneItems[0].getAttribute('aria-selected')).toBe('false');
      expect(sceneItems[2].getAttribute('aria-selected')).toBe('false');
    });
  });

  describe('Scene selection', () => {
    it('should call onSceneSwitch when scene is clicked', () => {
      const onSceneSwitch = jest.fn();
      render(<VerticalSceneNavigator {...defaultProps} onSceneSwitch={onSceneSwitch} />);

      const sceneItems = screen.getAllByTestId('vertical-scene-nav-scene');
      fireEvent.click(sceneItems[1]); // Click Verse

      expect(onSceneSwitch).toHaveBeenCalledWith('scene-2');
      expect(onSceneSwitch).toHaveBeenCalledTimes(1);
    });

    it('should select scene on Enter key press', () => {
      const onSceneSwitch = jest.fn();
      render(<VerticalSceneNavigator {...defaultProps} onSceneSwitch={onSceneSwitch} />);

      const sceneItems = screen.getAllByTestId('vertical-scene-nav-scene');
      fireEvent.keyDown(sceneItems[2], { key: 'Enter' });

      expect(onSceneSwitch).toHaveBeenCalledWith('scene-3');
    });

    it('should select scene on Space key press', () => {
      const onSceneSwitch = jest.fn();
      // Set activeSceneId to scene-2 so pressing Space on scene-1 selects it (not deselects)
      render(<VerticalSceneNavigator {...defaultProps} onSceneSwitch={onSceneSwitch} activeSceneId="scene-2" />);

      const sceneItems = screen.getAllByTestId('vertical-scene-nav-scene');
      fireEvent.keyDown(sceneItems[0], { key: ' ' });

      expect(onSceneSwitch).toHaveBeenCalledWith('scene-1');
    });

    it('should deselect scene when clicking already-active scene', () => {
      const onSceneSwitch = jest.fn();
      render(<VerticalSceneNavigator {...defaultProps} onSceneSwitch={onSceneSwitch} activeSceneId="scene-1" />);

      const sceneItems = screen.getAllByTestId('vertical-scene-nav-scene');
      fireEvent.click(sceneItems[0]); // Click the already-active scene

      expect(onSceneSwitch).toHaveBeenCalledWith(null);
    });

    it('should deselect scene when pressing Space on already-active scene', () => {
      const onSceneSwitch = jest.fn();
      render(<VerticalSceneNavigator {...defaultProps} onSceneSwitch={onSceneSwitch} activeSceneId="scene-1" />);

      const sceneItems = screen.getAllByTestId('vertical-scene-nav-scene');
      fireEvent.keyDown(sceneItems[0], { key: ' ' }); // Press Space on the already-active scene

      expect(onSceneSwitch).toHaveBeenCalledWith(null);
    });
  });

  describe('Add scene button', () => {
    it('should call onSceneCreate when add button is clicked', () => {
      const onSceneCreate = jest.fn();
      render(<VerticalSceneNavigator {...defaultProps} onSceneCreate={onSceneCreate} />);

      fireEvent.click(screen.getByTestId('vertical-scene-nav-add-btn'));

      expect(onSceneCreate).toHaveBeenCalledTimes(1);
    });
  });

  describe('Delete scene button', () => {
    it('should show delete button on active scene when multiple scenes exist', () => {
      render(<VerticalSceneNavigator {...defaultProps} activeSceneId="scene-1" />);
      expect(screen.getByTestId('vertical-scene-nav-delete-btn')).toBeTruthy();
    });

    it('should not show delete button when only one scene exists', () => {
      const singleScene = [mockScenes[0]];
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          scenes={singleScene}
          activeSceneId="scene-1"
        />
      );
      expect(screen.queryByTestId('vertical-scene-nav-delete-btn')).toBeNull();
    });

    it('should not show delete button when onSceneDelete is not provided', () => {
      render(
        <VerticalSceneNavigator
          scenes={mockScenes}
          activeSceneId="scene-1"
          onSceneSwitch={jest.fn()}
          onSceneCreate={jest.fn()}
        />
      );
      expect(screen.queryByTestId('vertical-scene-nav-delete-btn')).toBeNull();
    });

    it('should not render the confirm modal until delete is clicked', () => {
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          activeSceneId="scene-1"
        />
      );
      expect(screen.queryByTestId('scene-delete-confirm-modal')).toBeNull();
    });

    it('should open a styled confirm modal (not delete immediately) when delete is clicked', () => {
      const onSceneDelete = jest.fn();
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          onSceneDelete={onSceneDelete}
          activeSceneId="scene-1"
        />
      );

      fireEvent.click(screen.getByTestId('vertical-scene-nav-delete-btn'));

      // Modal appears; nothing is deleted yet.
      expect(screen.getByTestId('scene-delete-confirm-modal')).toBeTruthy();
      expect(onSceneDelete).not.toHaveBeenCalled();
    });

    it('should show the scene name, and whether Undo brings the scene back, in the modal', () => {
      const { rerender } = render(
        <VerticalSceneNavigator
          {...defaultProps}
          activeSceneId="scene-1"
        />
      );

      fireEvent.click(screen.getByTestId('vertical-scene-nav-delete-btn'));

      expect(screen.getByTestId('scene-delete-confirm-title').textContent).toBe('Delete scene?');
      const message = screen.getByTestId('scene-delete-confirm-message');
      expect(message.textContent).toContain('Intro'); // active scene's name
      expect(message.textContent).toContain('cannot be undone');
      rerender(<VerticalSceneNavigator {...defaultProps} activeSceneId="scene-1" undoRestoresScene />);
      expect(message.textContent).toMatch(/with its chords and its tracks\. Undo brings it back\.$/);
    });

    it('should call onSceneDelete when the modal is confirmed', () => {
      const onSceneDelete = jest.fn();
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          onSceneDelete={onSceneDelete}
          activeSceneId="scene-1"
        />
      );

      fireEvent.click(screen.getByTestId('vertical-scene-nav-delete-btn'));
      fireEvent.click(screen.getByTestId('scene-delete-confirm-confirm'));

      expect(onSceneDelete).toHaveBeenCalledWith('scene-1');
      expect(onSceneDelete).toHaveBeenCalledTimes(1);
      // Modal closes after confirming.
      expect(screen.queryByTestId('scene-delete-confirm-modal')).toBeNull();
    });

    it('should not call onSceneDelete when the modal is cancelled', () => {
      const onSceneDelete = jest.fn();
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          onSceneDelete={onSceneDelete}
          activeSceneId="scene-1"
        />
      );

      fireEvent.click(screen.getByTestId('vertical-scene-nav-delete-btn'));
      fireEvent.click(screen.getByTestId('scene-delete-confirm-cancel'));

      expect(onSceneDelete).not.toHaveBeenCalled();
      // Modal closes on cancel.
      expect(screen.queryByTestId('scene-delete-confirm-modal')).toBeNull();
    });

    it('should not trigger a scene switch when opening the delete modal (propagation stopped)', () => {
      const onSceneDelete = jest.fn();
      const onSceneSwitch = jest.fn();

      render(
        <VerticalSceneNavigator
          {...defaultProps}
          onSceneDelete={onSceneDelete}
          onSceneSwitch={onSceneSwitch}
          activeSceneId="scene-1"
        />
      );

      fireEvent.click(screen.getByTestId('vertical-scene-nav-delete-btn'));

      // Opening the modal must not select/deselect the scene.
      expect(onSceneSwitch).not.toHaveBeenCalled();

      // Confirming still deletes the intended scene.
      fireEvent.click(screen.getByTestId('scene-delete-confirm-confirm'));
      expect(onSceneDelete).toHaveBeenCalledWith('scene-1');
    });
  });

  describe('Pending scene indicator', () => {
    it('should show pending indicator when pendingSceneId matches and isPlaying', () => {
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          pendingSceneId="scene-2"
          isPlaying={true}
        />
      );

      expect(screen.getByText('→ Next')).toBeTruthy();
    });

    it('should not show pending indicator when not playing', () => {
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          pendingSceneId="scene-2"
          isPlaying={false}
        />
      );

      expect(screen.queryByText('→ Next')).toBeNull();
    });

    it('should apply pulse animation to pending scene', () => {
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          pendingSceneId="scene-2"
          isPlaying={true}
        />
      );

      const sceneItems = screen.getAllByTestId('vertical-scene-nav-scene');
      expect(sceneItems[1].className).toContain('animate-pulse');
    });
  });

  describe('Accessibility', () => {
    it('should have role="button" on scene items', () => {
      render(<VerticalSceneNavigator {...defaultProps} />);
      const sceneItems = screen.getAllByTestId('vertical-scene-nav-scene');
      sceneItems.forEach((item) => {
        expect(item.getAttribute('role')).toBe('button');
      });
    });

    it('should have tabIndex=0 for keyboard navigation', () => {
      render(<VerticalSceneNavigator {...defaultProps} />);
      const sceneItems = screen.getAllByTestId('vertical-scene-nav-scene');
      sceneItems.forEach((item) => {
        expect(item.getAttribute('tabIndex')).toBe('0');
      });
    });

    it('should have title attribute with scene name', () => {
      render(<VerticalSceneNavigator {...defaultProps} activeSceneId="scene-1" />);
      const sceneItems = screen.getAllByTestId('vertical-scene-nav-scene');
      expect(sceneItems[0].getAttribute('title')).toBe('Intro (active)');
      expect(sceneItems[1].getAttribute('title')).toBe('Verse');
    });
  });

  describe('Empty state', () => {
    it('should render only add button when no scenes', () => {
      render(<VerticalSceneNavigator {...defaultProps} scenes={[]} />);
      expect(screen.getByTestId('vertical-scene-nav-add-btn')).toBeTruthy();
      expect(screen.queryAllByTestId('vertical-scene-nav-scene').length).toBe(0);
    });
  });

  describe('Scene display name editing', () => {
    it('should render scene display name in editable input', () => {
      render(<VerticalSceneNavigator {...defaultProps} />);
      const input = screen.getByDisplayValue('Intro');
      expect(input).toBeTruthy();
      expect(input.tagName).toBe('INPUT');
    });

    it('should show placeholder when displayName is not set', () => {
      const scenesWithNoDisplayName: Scene[] = [
        {
          ...mockScenes[0],
          displayName: undefined,
        },
      ];
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          scenes={scenesWithNoDisplayName}
          activeSceneId="scene-1"
        />
      );
      const input = screen.getByPlaceholderText('Scene Name');
      expect(input).toBeTruthy();
      expect((input as HTMLInputElement).value).toBe('');
    });

    it('should update local state when typing in input', () => {
      render(<VerticalSceneNavigator {...defaultProps} />);
      const input = screen.getByDisplayValue('Intro');

      fireEvent.change(input, { target: { value: 'My Custom Name' } });

      expect((input as HTMLInputElement).value).toBe('My Custom Name');
    });

    it('should call onSceneDisplayNameChange on blur with changed value', () => {
      const onSceneDisplayNameChange = jest.fn();
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          onSceneDisplayNameChange={onSceneDisplayNameChange}
        />
      );

      const input = screen.getByDisplayValue('Intro');
      fireEvent.change(input, { target: { value: 'New Name' } });
      fireEvent.blur(input);

      expect(onSceneDisplayNameChange).toHaveBeenCalledWith('scene-1', 'New Name');
    });

    it('should not call onSceneDisplayNameChange on blur if value unchanged', () => {
      const onSceneDisplayNameChange = jest.fn();
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          onSceneDisplayNameChange={onSceneDisplayNameChange}
        />
      );

      const input = screen.getByDisplayValue('Intro');
      // Focus and blur without changing
      fireEvent.focus(input);
      fireEvent.blur(input);

      expect(onSceneDisplayNameChange).not.toHaveBeenCalled();
    });

    it('shows the name that was saved, not the blank that was typed, and keeps a refused edit in the box', async () => {
      const rename = async (accepted: boolean) => {
        const input = () => screen.getAllByPlaceholderText('Scene Name')[0] as HTMLInputElement;
        const view = render(<VerticalSceneNavigator {...defaultProps} onSceneDisplayNameChange={async () => accepted} />);
        fireEvent.change(input(), { target: { value: '' } });
        await act(async () => { fireEvent.blur(input()); });
        const shown = input().value;
        view.unmount();
        return shown;
      };
      expect(await rename(true)).toBe('Intro');
      expect(await rename(false)).toBe('');
    });

    it('should call onSceneDisplayNameChange with null when input is cleared', () => {
      const onSceneDisplayNameChange = jest.fn();
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          onSceneDisplayNameChange={onSceneDisplayNameChange}
        />
      );

      const input = screen.getByDisplayValue('Intro');
      fireEvent.change(input, { target: { value: '' } });
      fireEvent.blur(input);

      expect(onSceneDisplayNameChange).toHaveBeenCalledWith('scene-1', null);
    });

    it('should blur input on Enter key press', () => {
      render(<VerticalSceneNavigator {...defaultProps} />);
      const input = screen.getByDisplayValue('Intro') as HTMLInputElement;

      // Mock blur
      const blurSpy = jest.spyOn(input, 'blur');
      fireEvent.keyDown(input, { key: 'Enter' });

      expect(blurSpy).toHaveBeenCalled();
      blurSpy.mockRestore();
    });

    it('the Enter that takes a word from an input method does not end the renaming', () => {
      render(<VerticalSceneNavigator {...defaultProps} />);
      const input = screen.getByDisplayValue('Intro') as HTMLInputElement;

      // Mock blur
      const blurSpy = jest.spyOn(input, 'blur');
      fireEvent.keyDown(input, { key: 'Enter', isComposing: true });

      expect(blurSpy).not.toHaveBeenCalled();
      blurSpy.mockRestore();
    });

    it('should reset to original value and blur on Escape key press', () => {
      render(<VerticalSceneNavigator {...defaultProps} />);
      const input = screen.getByDisplayValue('Intro') as HTMLInputElement;

      // Change value
      fireEvent.change(input, { target: { value: 'Changed Name' } });
      expect(input.value).toBe('Changed Name');

      // Mock blur
      const blurSpy = jest.spyOn(input, 'blur');

      // Press Escape
      fireEvent.keyDown(input, { key: 'Escape' });

      expect(blurSpy).toHaveBeenCalled();
      blurSpy.mockRestore();
    });

    it('notes a name while it is typed; Escape takes the note back, and so does the save', async () => {
      const notes: unknown[] = [];
      const before = (window as any).electronAPI;
      (window as any).electronAPI = { ...before, noteEdit: (path: string, args: unknown[]) => {
        const note = [path, ...args];
        notes.push(note);
        return () => { if (notes.includes(note)) notes.splice(notes.indexOf(note), 1); };
      } };
      const saved = jest.fn(async () => true);
      render(<VerticalSceneNavigator {...defaultProps} onSceneDisplayNameChange={saved} />);
      const input = screen.getByDisplayValue('Intro') as HTMLInputElement;
      input.focus();
      for (const value of ['Ev', 'Evening']) fireEvent.change(input, { target: { value } });
      expect(notes).toEqual([['loopProject.updateSceneDisplayName', expect.any(String), 'Evening']]);
      fireEvent.keyDown(input, { key: 'Escape' });
      expect([notes, saved.mock.calls]).toEqual([[], []]);
      input.focus();
      fireEvent.change(input, { target: { value: 'Night' } });
      expect(notes).toHaveLength(1);
      await act(async () => { input.blur(); });
      expect(saved).toHaveBeenCalledTimes(1);
      expect(notes).toEqual([]);
      (window as any).electronAPI = before;
    });

    it('should not trigger scene selection when clicking input', () => {
      const onSceneSwitch = jest.fn();
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          onSceneSwitch={onSceneSwitch}
        />
      );

      const input = screen.getByDisplayValue('Verse');
      fireEvent.click(input);

      // Scene switch should not be triggered when clicking the input
      expect(onSceneSwitch).not.toHaveBeenCalled();
    });

    it('should persist edited value when parent updates scene.displayName', () => {
      const onSceneDisplayNameChange = jest.fn();
      const { rerender } = render(
        <VerticalSceneNavigator
          {...defaultProps}
          onSceneDisplayNameChange={onSceneDisplayNameChange}
        />
      );

      // Edit the input
      const input = screen.getByDisplayValue('Intro');
      fireEvent.change(input, { target: { value: 'Updated Name' } });
      fireEvent.blur(input);

      expect(onSceneDisplayNameChange).toHaveBeenCalledWith('scene-1', 'Updated Name');

      // Simulate parent updating the scene.displayName
      const updatedScenes: Scene[] = mockScenes.map(s =>
        s.id === 'scene-1' ? { ...s, displayName: 'Updated Name' } : s
      );
      rerender(
        <VerticalSceneNavigator
          {...defaultProps}
          scenes={updatedScenes}
          onSceneDisplayNameChange={onSceneDisplayNameChange}
        />
      );

      // The input should still show the updated value
      expect(screen.getByDisplayValue('Updated Name')).toBeTruthy();
    });

    it('should have minimum width to display placeholder', () => {
      const scenesWithNoDisplayName: Scene[] = [
        {
          ...mockScenes[0],
          displayName: undefined,
        },
      ];
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          scenes={scenesWithNoDisplayName}
          activeSceneId="scene-1"
        />
      );

      const input = screen.getByPlaceholderText('Scene Name') as HTMLInputElement;
      // The style should have a minimum width of 11ch
      expect(input.style.width).toBe('11ch');
    });
  });

  describe('Duplicate scene button', () => {
    it('should show duplicate button on active scene when onSceneDuplicate is provided', () => {
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          onSceneDuplicate={jest.fn()}
          activeSceneId="scene-1"
        />
      );
      expect(screen.getByTestId('vertical-scene-nav-duplicate-btn')).toBeTruthy();
    });

    it('should not show duplicate button when onSceneDuplicate is not provided', () => {
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          activeSceneId="scene-1"
        />
      );
      expect(screen.queryByTestId('vertical-scene-nav-duplicate-btn')).toBeNull();
    });

    it('should call onSceneDuplicate with correct scene ID when clicked', () => {
      const onSceneDuplicate = jest.fn();
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          onSceneDuplicate={onSceneDuplicate}
          activeSceneId="scene-1"
        />
      );

      fireEvent.click(screen.getByTestId('vertical-scene-nav-duplicate-btn'));

      expect(onSceneDuplicate).toHaveBeenCalledWith('scene-1');
    });

    it('ignores a second click while a copy is being made, then accepts the next gesture', async () => {
      // The control owns "one gesture, one copy": a double click must not make two scenes.
      const finish: Array<() => void> = [];
      const onSceneDuplicate = jest.fn(() => new Promise<void>(resolve => { finish.push(resolve); }));
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          onSceneDuplicate={onSceneDuplicate}
          activeSceneId="scene-1"
        />
      );
      const button = screen.getByTestId('vertical-scene-nav-duplicate-btn');

      fireEvent.click(button);
      fireEvent.click(button);
      expect(onSceneDuplicate).toHaveBeenCalledTimes(1);

      await act(async () => { finish.forEach(done => done()); });
      fireEvent.click(button);
      expect(onSceneDuplicate).toHaveBeenCalledTimes(2);
      await act(async () => { finish.forEach(done => done()); });
    });

    it('should not show duplicate button on inactive scenes', () => {
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          onSceneDuplicate={jest.fn()}
          activeSceneId="scene-2"
        />
      );

      // Only one duplicate button should exist (on the active scene-2)
      const btns = screen.getAllByTestId('vertical-scene-nav-duplicate-btn');
      expect(btns).toHaveLength(1);

      // Verify it's on scene-2 by checking the parent scene element
      const sceneItems = screen.getAllByTestId('vertical-scene-nav-scene');
      // scene-2 is at index 1 (sorted by position)
      expect(sceneItems[1].querySelector('[data-testid="vertical-scene-nav-duplicate-btn"]')).toBeTruthy();
      expect(sceneItems[0].querySelector('[data-testid="vertical-scene-nav-duplicate-btn"]')).toBeNull();
    });

    it('should stop click propagation (not trigger scene switch)', () => {
      const onSceneDuplicate = jest.fn();
      const onSceneSwitch = jest.fn();
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          onSceneDuplicate={onSceneDuplicate}
          onSceneSwitch={onSceneSwitch}
          activeSceneId="scene-1"
        />
      );

      fireEvent.click(screen.getByTestId('vertical-scene-nav-duplicate-btn'));

      expect(onSceneDuplicate).toHaveBeenCalled();
      expect(onSceneSwitch).not.toHaveBeenCalled();
    });
  });

  describe('Export to Ableton button', () => {
    it('renders an export button on every scene row', () => {
      render(<VerticalSceneNavigator {...defaultProps} onExportSceneToAbleton={jest.fn()} />);
      expect(screen.getByTestId('vertical-scene-nav-export-ableton-btn-scene-1')).toBeTruthy();
      expect(screen.getByTestId('vertical-scene-nav-export-ableton-btn-scene-2')).toBeTruthy();
      expect(screen.getByTestId('vertical-scene-nav-export-ableton-btn-scene-3')).toBeTruthy();
    });

    it('renders no export button when onExportSceneToAbleton is omitted', () => {
      render(<VerticalSceneNavigator {...defaultProps} />);
      expect(screen.queryByTestId('vertical-scene-nav-export-ableton-btn-scene-1')).toBeNull();
    });

    it('calls onExportSceneToAbleton with the scene id and stops propagation', () => {
      const onExportSceneToAbleton = jest.fn();
      const onSceneSwitch = jest.fn();
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          onExportSceneToAbleton={onExportSceneToAbleton}
          onSceneSwitch={onSceneSwitch}
        />
      );

      fireEvent.click(screen.getByTestId('vertical-scene-nav-export-ableton-btn-scene-3'));

      expect(onExportSceneToAbleton).toHaveBeenCalledWith('scene-3');
      expect(onSceneSwitch).not.toHaveBeenCalled();
    });
  });

  describe('Export audio (WAV bounce) button', () => {
    it('renders a WAV export button on every scene row', () => {
      render(<VerticalSceneNavigator {...defaultProps} onExportSceneAudio={jest.fn()} />);
      expect(screen.getByTestId('vertical-scene-nav-export-audio-btn-scene-1')).toBeTruthy();
      expect(screen.getByTestId('vertical-scene-nav-export-audio-btn-scene-2')).toBeTruthy();
      expect(screen.getByTestId('vertical-scene-nav-export-audio-btn-scene-3')).toBeTruthy();
    });

    it('renders no WAV export button when onExportSceneAudio is omitted', () => {
      render(<VerticalSceneNavigator {...defaultProps} />);
      expect(screen.queryByTestId('vertical-scene-nav-export-audio-btn-scene-1')).toBeNull();
    });

    it('calls onExportSceneAudio with the scene id and stops propagation', () => {
      const onExportSceneAudio = jest.fn();
      const onSceneSwitch = jest.fn();
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          onExportSceneAudio={onExportSceneAudio}
          onSceneSwitch={onSceneSwitch}
        />
      );

      fireEvent.click(screen.getByTestId('vertical-scene-nav-export-audio-btn-scene-2'));

      expect(onExportSceneAudio).toHaveBeenCalledWith('scene-2');
      expect(onSceneSwitch).not.toHaveBeenCalled();
    });

    it('disables only the in-flight scene while exportingSceneId matches', () => {
      const onExportSceneAudio = jest.fn();
      render(
        <VerticalSceneNavigator
          {...defaultProps}
          onExportSceneAudio={onExportSceneAudio}
          exportingSceneId="scene-2"
        />
      );

      const busy = screen.getByTestId('vertical-scene-nav-export-audio-btn-scene-2') as HTMLButtonElement;
      const idle = screen.getByTestId('vertical-scene-nav-export-audio-btn-scene-1') as HTMLButtonElement;
      expect(busy.disabled).toBe(true);
      expect(busy.title).toBe('Exporting…');
      expect(idle.disabled).toBe(false);

      fireEvent.click(busy);
      expect(onExportSceneAudio).not.toHaveBeenCalled();
    });
  });

  describe('Transition scenes (Migration 073)', () => {
    const transitionScene: Scene = {
      id: 'scene-4',
      name: 'Intro → Verse',
      displayName: 'Intro → Verse',
      position: 3,
      color: '#9333EA',
      chordProgression: {
        key: { tonic: 'G', mode: 'minor' as const },
        chords: ['Gm', 'Eb', 'D', 'Gm'],
        barsPerChord: 1,
        locked: false,
      },
      bars: 4,
      startBar: 0,
      engineFolderId: null,
      collapsed: false,
      sceneType: 'transition',
      transitionFromSceneId: 'scene-1', // Intro
      transitionToSceneId: 'scene-2', // Verse
      createdAt: new Date(),
    };

    const propsWithTransition = {
      ...defaultProps,
      scenes: [...mockScenes, transitionScene],
    };

    it('renders a transition badge on transition scenes only', () => {
      render(<VerticalSceneNavigator {...propsWithTransition} />);
      const badges = screen.getAllByTestId('vertical-scene-nav-transition-badge');
      expect(badges).toHaveLength(1);
      expect(badges[0].textContent).toContain('Transition');
    });

    it('shows the from → to flow in the transition subtitle', () => {
      render(<VerticalSceneNavigator {...propsWithTransition} />);
      const subtitle = screen.getByTestId('vertical-scene-nav-transition-subtitle');
      expect(subtitle.textContent).toContain('Intro');
      expect(subtitle.textContent).toContain('Verse');
      expect(subtitle.textContent).toContain('→');
    });

    it('leaves ordinary scenes with their key/bars subtitle (no badge)', () => {
      render(<VerticalSceneNavigator {...propsWithTransition} />);
      // Ordinary scene subtitle still shows the key.
      expect(screen.getByText(/C major/)).toBeTruthy();
      // Only the one transition scene has a badge.
      expect(screen.getAllByTestId('vertical-scene-nav-transition-badge')).toHaveLength(1);
    });
  });
});
