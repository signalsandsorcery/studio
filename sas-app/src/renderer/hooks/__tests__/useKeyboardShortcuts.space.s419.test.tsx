/**
 * @jest-environment jsdom
 *
 * S-419 (D-223): "the space bar should be play/stop in whatever context is currently active, when in double space
 * bar plays/stops the current slected scence". The window's keyboard hook end to end (fake timers): one Space
 * toggles the active row at once; a second within DOUBLE_SPACE_WINDOW_MS converts to the selected scene (stop the
 * arrangement the first press started, then play the scene; swallowed in the scene row); auto-repeat, typing
 * targets, a focused button, an open modal and Cmd+Space are left alone; a busy refusal on the second press leaves
 * the scene stopped.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { act, fireEvent, render } from '@testing-library/react';
import React from 'react';

import { commandTargets } from '../../commands';
import { DOUBLE_SPACE_WINDOW_MS } from '../../commands/space-transport';
import { transportContext } from '../../commands/transport-context';
import type { ArrangementTransportTarget, DeckTarget } from '../../commands/types';
import { useKeyboardShortcuts } from '../useKeyboardShortcuts';

const Shortcuts = (): null => {
  useKeyboardShortcuts();
  return null;
};

const arr = { playing: false, pending: false, freezing: false };
const deck = { playing: false, refuse: false };
const calls: string[] = [];

const arrangement: ArrangementTransportTarget = {
  isPlaying: (): boolean => arr.playing,
  isPending: (): boolean => arr.pending,
  justEnded: () => false,
  freezeBusy: (): boolean => arr.freezing,
  canPlay: (): boolean => true,
  play: async (): Promise<void> => {
    calls.push('arrangement.play');
    arr.playing = true;
    deck.playing = false; // D-039: the engine hands the output to the arrangement
  },
  stop: async (): Promise<void> => {
    calls.push('arrangement.stop');
    arr.playing = false;
    arr.pending = false;
  },
  playButton: (): Element | null => null,
};

const loopA: DeckTarget = {
  isPlaying: (): boolean => deck.playing,
  togglePlay: async (): Promise<void> => {
    calls.push(deck.playing ? 'deck.stop' : deck.refuse ? 'deck.play-refused' : 'deck.play');
    if (deck.playing) deck.playing = false;
    else if (!deck.refuse) {
      deck.playing = true;
      arr.playing = false; // D-039
    }
  },
  playButton: (): Element | null => null,
};

let releases: Array<() => void> = [];
let t0 = 1_000_000;

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

/** Press Space on `target` at `atMs` after the test's start. */
async function space(atMs: number, target: Element = document.body, init: Record<string, unknown> = {}): Promise<boolean> {
  jest.setSystemTime(t0 + atMs);
  let notPrevented = true;
  act(() => {
    notPrevented = fireEvent.keyDown(target, { key: ' ', code: 'Space', ...init });
  });
  await flush();
  return notPrevented;
}

beforeEach(() => {
  jest.useFakeTimers();
  t0 += 100_000;
  jest.setSystemTime(t0);
  Object.assign(arr, { playing: false, pending: false, freezing: false });
  Object.assign(deck, { playing: false, refuse: false });
  calls.length = 0;
  releases = [commandTargets().set('arrangement-transport', arrangement), commandTargets().set('deck:loop-a', loopA)];
  transportContext().set('scene');
  document.body.innerHTML = '';
});

afterEach(() => {
  for (const r of releases) r();
  jest.useRealTimers();
});

describe('Space: one global transport key', () => {
  it('single press in the arrangement row starts the arrangement at once; again stops it', async () => {
    render(<Shortcuts />);
    transportContext().set('arrangement');
    expect(await space(0)).toBe(false); // ours: default prevented (no page scroll)
    expect(calls).toEqual(['arrangement.play']);
    await space(1000);
    expect(calls).toEqual(['arrangement.play', 'arrangement.stop']);
  });

  it('single press in the scene row toggles the selected scene', async () => {
    render(<Shortcuts />);
    await space(0);
    expect(calls).toEqual(['deck.play']);
  });

  it('double press after a start: the arrangement stops and the selected scene plays', async () => {
    render(<Shortcuts />);
    transportContext().set('arrangement');
    await space(0);
    await space(DOUBLE_SPACE_WINDOW_MS - 50);
    expect(calls).toEqual(['arrangement.play', 'arrangement.stop', 'deck.play']);
    expect(arr.playing).toBe(false);
    expect(deck.playing).toBe(true);
  });

  it('double press after a stop: the selected scene plays, the arrangement is not restarted', async () => {
    render(<Shortcuts />);
    transportContext().set('arrangement');
    arr.playing = true;
    await space(0);
    await space(120);
    expect(calls).toEqual(['arrangement.stop', 'deck.play']);
    expect(arr.playing).toBe(false);
  });

  it('double press in the scene row: the second press is swallowed', async () => {
    render(<Shortcuts />);
    await space(0);
    expect(await space(100)).toBe(false); // still ours (prevented), just no command
    expect(calls).toEqual(['deck.play']);
  });

  it('double across contexts: the first press (arrangement) decides', async () => {
    render(<Shortcuts />);
    transportContext().set('arrangement');
    await space(0);
    transportContext().set('scene');
    await space(150);
    expect(calls).toEqual(['arrangement.play', 'arrangement.stop', 'deck.play']);
  });

  it('presses further apart than the window are two singles', async () => {
    render(<Shortcuts />);
    await space(0);
    await space(DOUBLE_SPACE_WINDOW_MS + 1);
    expect(calls).toEqual(['deck.play', 'deck.stop']);
  });

  it('auto-repeat (Space held) does nothing more, and is swallowed', async () => {
    render(<Shortcuts />);
    await space(0);
    expect(await space(40, document.body, { repeat: true })).toBe(false);
    await space(80, document.body, { repeat: true });
    expect(calls).toEqual(['deck.play']);
  });

  it('typing targets keep Space', async () => {
    render(<Shortcuts />);
    document.body.innerHTML = '<input id="i"/><textarea id="t"></textarea><div id="c" contenteditable="true"></div>';
    for (const id of ['i', 't', 'c']) {
      expect(await space(0, document.getElementById(id) as Element)).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it('a KEYBOARD-focused button (or scene card) activates natively instead', async () => {
    render(<Shortcuts />);
    document.body.innerHTML = '<button id="b">Create</button><div id="card" role="button" tabindex="0"></div>';
    for (const [id, at] of [['b', 0], ['card', 1000]] as const) {
      const el = document.getElementById(id) as HTMLElement;
      fireEvent.keyDown(document.body, { key: 'Tab' });
      act(() => el.focus());
      expect(await space(at, el)).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it('an open modal takes Space away', async () => {
    render(<Shortcuts />);
    document.body.innerHTML = '<div role="dialog">Settings</div>';
    expect(await space(0)).toBe(true);
    expect(calls).toEqual([]);
  });

  it('Cmd / Ctrl / Alt + Space are not ours', async () => {
    render(<Shortcuts />);
    await space(0, document.body, { metaKey: true });
    await space(1000, document.body, { ctrlKey: true });
    await space(2000, document.body, { altKey: true });
    expect(calls).toEqual([]);
  });

  it('a busy refusal on the second press: the arrangement is stopped, the scene stays stopped, the next press is a new single', async () => {
    render(<Shortcuts />);
    transportContext().set('arrangement');
    deck.refuse = true; // runDeckPlay refuses (e.g. TRANSITION_RENDER_IN_PROGRESS): the button's notice shows
    await space(0);
    await space(100);
    expect(calls).toEqual(['arrangement.play', 'arrangement.stop', 'deck.play-refused']);
    expect(deck.playing).toBe(false);
    expect(arr.playing).toBe(false);
    await space(200);
    expect(calls).toEqual(['arrangement.play', 'arrangement.stop', 'deck.play-refused', 'arrangement.play']);
  });

  it('S-255 through Space: no start during a freeze', async () => {
    render(<Shortcuts />);
    transportContext().set('arrangement');
    arr.freezing = true;
    await space(0);
    expect(calls).toEqual([]);
  });
});
