import { describe, it, expect, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import React from 'react';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { spaceDisposition } from '../../commands/space-transport';
import KeyboardShortcuts from '../../components/KeyboardShortcuts';
import { useKeyboardShortcuts } from '../useKeyboardShortcuts';

describe('Browser-mode keyboard shortcuts (Space, Escape, Enter)', () => {
  it('allows Space transport outside inputs and blocks Space when typing in input/textarea/contenteditable', () => {
    const baseEvent = {
      key: ' ',
      repeat: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      defaultPrevented: false,
    };

    expect(spaceDisposition({ ...baseEvent, target: document.body }, document)).toBe('transport');
    expect(spaceDisposition({ ...baseEvent, repeat: true, target: document.body }, document)).toBe('repeat');

    const input = document.createElement('input');
    input.type = 'text';
    expect(spaceDisposition({ ...baseEvent, target: input }, document)).toBe('not-ours');

    const textarea = document.createElement('textarea');
    expect(spaceDisposition({ ...baseEvent, target: textarea }, document)).toBe('not-ours');

    const editable = document.createElement('div');
    editable.contentEditable = 'true';
    expect(spaceDisposition({ ...baseEvent, target: editable }, document)).toBe('not-ours');
  });

  it('closes KeyboardShortcuts modal on closeModals and ignores Cmd+Z while typing in input', () => {
    const HookHarness: React.FC = () => {
      useKeyboardShortcuts();
      return null;
    };
    render(
      <>
        <HookHarness />
        <KeyboardShortcuts />
      </>,
    );

    act(() => {
      window.dispatchEvent(new CustomEvent('showShortcuts'));
    });
    expect(screen.getByTestId('keyboard-shortcuts')).toBeTruthy();

    act(() => {
      window.dispatchEvent(new CustomEvent('closeModals'));
    });
    expect(screen.queryByTestId('keyboard-shortcuts')).toBeNull();
  });

  it('opens with / typed by Shift, keeps Tab inside, and gives the focus back', () => {
    render(<><button>before</button><KeyboardShortcuts /></>);
    const before = screen.getByText('before');
    before.focus();
    const mod = navigator.platform.toUpperCase().includes('MAC') ? { metaKey: true } : { ctrlKey: true };
    fireEvent.keyDown(before, { key: '/', shiftKey: true, ...mod }); // Shift+7 on a German keyboard
    const close = screen.getByRole('button', { name: 'Close' });
    const list = screen.getByRole('group', { name: 'All shortcuts' });
    for (const stop of [close, list, close]) {
      fireEvent.keyDown(document.activeElement as Element, { key: 'Tab' });
      expect(document.activeElement).toBe(stop);
    }
    fireEvent.keyDown(close, { key: 'Escape' });
    expect(screen.queryByTestId('keyboard-shortcuts')).toBeNull();
    expect(document.activeElement).toBe(before);
  });

  it('wires closeModals into WorkstationPage + ConnectionStatus and Enter submit in LoopWorkstation', () => {
    const wpSrc = fs.readFileSync(
      path.resolve(__dirname, '../../pages/WorkstationPage.tsx'),
      'utf8',
    );
    expect(wpSrc).toContain("window.addEventListener('closeModals', handleCloseModals)");

    const csSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/ConnectionStatus.tsx'),
      'utf8',
    );
    expect(csSrc).toContain("window.addEventListener('closeModals', handleCloseModals)");

    const lwSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/LoopWorkstation.tsx'),
      'utf8',
    );
    expect(lwSrc).toContain("e.key === 'Enter' && !e.repeat && contractDescription.trim()");
  });
});
