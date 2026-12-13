/**
 * S-134: the fold chevron's tooltip names the shortcut as THIS platform types
 * it — DeckRows listens for (⌘ or Ctrl) + ⌥/Alt + ↑/↓, so Windows reads
 * Ctrl+Alt, never ⌘⌥.
 */
import { render, screen } from '@testing-library/react';
import React from 'react';

import { DeckCollapseToggle, foldShortcutLabel } from '../DeckCollapseToggle';

describe('foldShortcutLabel (S-134)', () => {
  it('Mac: ⌘⌥ + the arrow', () => {
    expect(foldShortcutLabel('↑', true)).toBe('⌘⌥↑');
    expect(foldShortcutLabel('↓', true)).toBe('⌘⌥↓');
  });

  it('Windows / Linux: Ctrl+Alt + the arrow', () => {
    expect(foldShortcutLabel('↑', false)).toBe('Ctrl+Alt+↑');
    expect(foldShortcutLabel('↓', false)).toBe('Ctrl+Alt+↓');
  });

  it('the chevron\'s title points the way the row moves, with this platform\'s shortcut', () => {
    render(<DeckCollapseToggle row="composer" collapsed={false} onToggle={jest.fn()} />);
    expect(screen.getByTestId('deck-collapse-composer').getAttribute('title')).toBe(`Hide composer (${foldShortcutLabel('↑')})`);
  });
});
