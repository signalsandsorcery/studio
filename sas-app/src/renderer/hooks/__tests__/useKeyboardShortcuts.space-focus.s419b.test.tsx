/**
 * @jest-environment jsdom
 *
 * S-419 follow-up (mgmt, after D-223): Space after a CLICK is the transport key. A scene card, a button or a tab keeps
 * its native Space only when focus reached it by keyboard (`:focus-visible`, FocusModalityTracker); after a mouse
 * click Chromium leaves focus on it, and Space used to activate it (deselect the card, mute again) instead of playing.
 * The hook takes Space in the capture phase, so the card's own Space handler never runs first.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { act, fireEvent, render, screen } from '@testing-library/react';
import React, { useState } from 'react';

import { commandTargets } from '../../commands';
import { FocusModalityTracker } from '../../commands/focus-modality';
import { spaceDisposition } from '../../commands/space-transport';
import { transportContext } from '../../commands/transport-context';
import type { DeckTarget } from '../../commands/types';
import { useKeyboardShortcuts } from '../useKeyboardShortcuts';

const deck = { playing: false };
const deckCalls: string[] = [];
const loopA: DeckTarget = {
  isPlaying: (): boolean => deck.playing,
  togglePlay: async (): Promise<void> => {
    deckCalls.push(deck.playing ? 'stop' : 'play');
    deck.playing = !deck.playing;
  },
  playButton: (): Element | null => null,
};

/** A scene card with the real cards' keyboard rule (VerticalSceneNavigator: Enter/Space toggles the selection). */
function Workstation(): React.ReactElement {
  useKeyboardShortcuts();
  const [selected, setSelected] = useState<string | null>('verse');
  const [muted, setMuted] = useState(false);
  const toggle = (id: string): void => setSelected((cur) => (cur === id ? null : id));
  return (
    <div data-transport-context="scene">
      <div
        data-testid="scene-card-verse"
        role="button"
        tabIndex={0}
        data-selected={selected === 'verse' ? 'true' : 'false'}
        onClick={(): void => toggle('verse')}
        onKeyDown={(e: React.KeyboardEvent): void => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggle('verse');
          }
        }}
      >
        Verse
      </div>
      <button data-testid="mute" data-muted={muted ? 'true' : 'false'} onClick={(): void => setMuted((m) => !m)}>
        M
      </button>
    </div>
  );
}

/** A real click: pointer down (focus moves), then the click. */
function mouseClick(el: HTMLElement): void {
  act(() => {
    fireEvent.pointerDown(el);
    fireEvent.mouseDown(el);
    el.focus();
    fireEvent.mouseUp(el);
    fireEvent.click(el);
  });
}

/** Tab onto an element (keyboard focus). */
function tabTo(el: HTMLElement): void {
  act(() => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Tab' });
    el.focus();
  });
}

async function space(el: Element, atMs: number): Promise<void> {
  jest.setSystemTime(1_000_000 + atMs);
  act(() => {
    fireEvent.keyDown(el, { key: ' ', code: 'Space' });
    fireEvent.keyUp(el, { key: ' ', code: 'Space' });
  });
  await act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

let release: () => void = () => undefined;
beforeEach(() => {
  jest.useFakeTimers();
  deck.playing = false;
  deckCalls.length = 0;
  release = commandTargets().set('deck:loop-a', loopA);
  transportContext().set('scene');
});
afterEach(() => {
  release();
  jest.useRealTimers();
});

describe('Space after a click is the transport key (S-419 follow-up)', () => {
  it('mouse-click a scene card, then Space: the selected scene plays and the card selection is unchanged', async () => {
    render(<Workstation />);
    const card = screen.getByTestId('scene-card-verse');
    mouseClick(card); // the click toggles the card (deselect), as a click does
    expect(card.getAttribute('data-selected')).toBe('false');
    mouseClick(card); // selected again
    expect(card.getAttribute('data-selected')).toBe('true');
    expect(document.activeElement).toBe(card);
    await space(card, 0);
    expect(deckCalls).toEqual(['play']);
    expect(card.getAttribute('data-selected')).toBe('true');
  });

  it('Tab to a scene card, then Space: native — the card toggles, nothing plays', async () => {
    render(<Workstation />);
    const card = screen.getByTestId('scene-card-verse');
    tabTo(card);
    await space(card, 0);
    expect(card.getAttribute('data-selected')).toBe('false');
    expect(deckCalls).toEqual([]);
  });

  it('mouse-click Mute, then Space: the scene plays, mute unchanged (its keydown and keyup never reach it)', async () => {
    render(<Workstation />);
    const mute = screen.getByTestId('mute');
    mouseClick(mute);
    expect(mute.getAttribute('data-muted')).toBe('true');
    const seen: string[] = [];
    mute.addEventListener('keydown', () => seen.push('keydown'));
    mute.addEventListener('keyup', () => seen.push('keyup'));
    await space(mute, 0);
    expect(deckCalls).toEqual(['play']);
    expect(mute.getAttribute('data-muted')).toBe('true');
    expect(seen).toEqual([]);
  });

  it('Tab to Mute, then Space: the keys reach the button (native activation), nothing plays', async () => {
    render(<Workstation />);
    const mute = screen.getByTestId('mute');
    tabTo(mute);
    const seen: string[] = [];
    mute.addEventListener('keydown', () => seen.push('keydown'));
    mute.addEventListener('keyup', () => seen.push('keyup'));
    await space(mute, 0);
    expect(seen).toEqual(['keydown', 'keyup']);
    expect(deckCalls).toEqual([]);
  });

  it('a click elsewhere after keyboard focus: the next focus by pointer gives Space back to the transport', async () => {
    render(<Workstation />);
    const card = screen.getByTestId('scene-card-verse');
    tabTo(card);
    mouseClick(screen.getByTestId('mute'));
    mouseClick(card);
    await space(card, 0);
    expect(deckCalls).toEqual(['play']);
  });
});

describe('FocusModalityTracker + the filter', () => {
  it('keyboard focus vs pointer focus; a mouse-focused checkbox gives Space to the transport, a text input never does', () => {
    document.body.innerHTML = '<input id="cb" type="checkbox"/><input id="txt"/><button id="b">x</button>';
    const tracker = new FocusModalityTracker();
    const off = tracker.install(window);
    try {
      const cb = document.getElementById('cb') as HTMLElement;
      const txt = document.getElementById('txt') as HTMLElement;
      const b = document.getElementById('b') as HTMLElement;
      const ev = (target: Element): Parameters<typeof spaceDisposition>[0] => ({
        key: ' ', repeat: false, metaKey: false, ctrlKey: false, altKey: false, defaultPrevented: false, target,
      });
      const kb = (el: Element): boolean => tracker.isKeyboardFocused(el);

      fireEvent.pointerDown(cb);
      cb.focus();
      expect(tracker.isKeyboardFocused(cb)).toBe(false);
      expect(spaceDisposition(ev(cb), document, kb)).toBe('transport');

      fireEvent.keyDown(cb, { key: 'Tab' });
      b.focus();
      expect(tracker.isKeyboardFocused(b)).toBe(true);
      expect(spaceDisposition(ev(b), document, kb)).toBe('not-ours');

      fireEvent.pointerDown(txt);
      txt.focus();
      expect(spaceDisposition(ev(txt), document, kb)).toBe('not-ours');

      // a modifier press alone does not make the next focus a keyboard one
      fireEvent.pointerDown(b);
      fireEvent.keyDown(b, { key: 'Shift' });
      cb.focus();
      expect(tracker.isKeyboardFocused(cb)).toBe(false);
    } finally {
      off();
      document.body.innerHTML = '';
    }
  });
});
