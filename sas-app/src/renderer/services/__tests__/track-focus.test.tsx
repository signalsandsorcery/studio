/**
 * @jest-environment jsdom
 *
 * S-236 (D-099): the track in focus in Compose is marked so Steve finds it at a glance seconds later.
 * One host style rule keyed on the SDK TrackRow's `data-track-db-id`, aimed at its inner row: one
 * pulse on arrival from the arranger, then a persistent accent edge + subtle tint; touching another
 * Compose row moves it (no pulse), touching the focused one keeps it, a project switch clears it.
 * The id is escaped (CSS.escape, quoted) — no id can break or inject into the rule; only a real
 * TrackRow's inner row can match. The guard renders the REAL SDK TrackRow (the pin-harness
 * convention) so a markup change fails here instead of the mark silently vanishing.
 */
import React from 'react';
import { render } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { TrackRow } from '../../../../../sas-plugin-sdk/src/components/TrackRow';
import {
  TRACK_FOCUS_PULSE_MS,
  TRACK_FOCUS_STYLE_ID,
  TRACK_ROW_SELECTOR,
  TrackFocus,
  escapeCssValue,
  trackFocusCss,
} from '../track-focus';

interface Timer {
  cb: () => void;
  ms: number;
}
let timers: Timer[];
let focus: TrackFocus;

const styleText = (): string => document.getElementById(TRACK_FOCUS_STYLE_ID)?.textContent ?? '';
const runTimers = (): void => {
  for (const t of timers.splice(0)) t.cb();
};

/** A TrackRow-shaped row: wrapper[data-track-db-id] > inner row > a control. */
function addRow(trackDbId: string): { wrapper: HTMLElement; inner: HTMLElement; button: HTMLButtonElement } {
  const wrapper = document.createElement('div');
  wrapper.setAttribute('data-track-db-id', trackDbId);
  const inner = document.createElement('div');
  inner.setAttribute('data-testid', 'sdk-track-row');
  const button = document.createElement('button');
  inner.appendChild(button);
  wrapper.appendChild(inner);
  document.body.appendChild(wrapper);
  return { wrapper, inner, button };
}

/** The elements the rule's selector (without its pseudo-element) matches. */
const matched = (css: string): Element[] => {
  const selector = /^(.*?)::before/m.exec(css)?.[1]?.trim();
  return selector ? Array.from(document.querySelectorAll(selector)) : [];
};

beforeEach(() => {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  timers = [];
  focus = new TrackFocus({
    doc: document,
    setTimer: (cb: () => void, ms: number): unknown => {
      const t = { cb, ms };
      timers.push(t);
      return t;
    },
    clearTimer: (handle: unknown): void => {
      timers = timers.filter((t) => t !== handle);
    },
  });
});

describe('the rule', () => {
  it('no focused track: no rule', () => {
    expect(trackFocusCss(null, false)).toBe('');
  });

  it('aims at the focused TrackRow inner row only — not its wrapper, not another track, not a non-row element', () => {
    const a = addRow('trk-a');
    addRow('trk-b');
    const stray = document.createElement('span');
    stray.setAttribute('data-track-db-id', 'trk-a'); // carries the id but is no TrackRow
    const strayChild = document.createElement('div');
    stray.appendChild(strayChild);
    document.body.appendChild(stray);
    expect(matched(trackFocusCss('trk-a', false))).toEqual([a.inner]);
  });

  it('every row of the same track is marked (a duplicate panel row)', () => {
    const one = addRow('trk-dup');
    const two = addRow('trk-dup');
    expect(matched(trackFocusCss('trk-dup', false))).toEqual([one.inner, two.inner]);
  });

  it('the id is escaped and quoted: a hostile id cannot close the selector or add rules', () => {
    const hostile = 'x"] , body { display: none } [a="';
    const css = trackFocusCss(hostile, false);
    expect(css).not.toContain('body {');
    expect(css.split('\n')).toHaveLength(3); // isolation, ::before, ::after — nothing smuggled in
    expect(escapeCssValue(hostile)).not.toMatch(/["{}\]]/); // every risky character escaped
    // Still matches a row that really carries that id.
    const row = addRow(hostile);
    expect(matched(css)).toEqual([row.inner]);
  });

  it('uses CSS.escape when the platform has it', () => {
    const g = globalThis as unknown as { CSS?: { escape?: (v: string) => string } };
    const had = g.CSS;
    g.CSS = { escape: (v: string): string => `ESC(${v})` };
    try {
      expect(escapeCssValue('id')).toBe('ESC(id)');
    } finally {
      g.CSS = had;
    }
  });

  it('a pulse adds the one-shot animation; the resting rule has none', () => {
    expect(trackFocusCss('t', true)).toContain(`animation: sas-track-focus-pulse ${TRACK_FOCUS_PULSE_MS}ms ease-out 1`);
    expect(trackFocusCss('t', true)).toContain('@keyframes sas-track-focus-pulse');
    expect(trackFocusCss('t', false)).not.toContain('animation');
  });
});

describe('the focus', () => {
  it('arrival from the arranger: pulses once, then rests (a later remount never pulses again) — and persists', () => {
    focus.focus('trk-a', { pulse: true });
    expect(styleText()).toContain('animation');
    expect(timers).toHaveLength(1);
    runTimers();
    expect(styleText()).not.toContain('animation');
    expect(styleText()).toContain('[data-track-db-id="trk-a"]');
    expect(focus.current()).toBe('trk-a'); // no fade-out: it stays
    expect(timers).toHaveLength(0);
  });

  it('a new arranger selection moves it (and pulses); re-selecting the same track pulses again', () => {
    focus.focus('trk-a', { pulse: true });
    focus.focus('trk-b', { pulse: true });
    expect(timers).toHaveLength(1); // the first pulse's timer was replaced
    expect(styleText()).toContain('"trk-b"');
    expect(styleText()).not.toContain('"trk-a"');
    runTimers();
    focus.focus('trk-b', { pulse: true });
    expect(styleText()).toContain('animation');
  });

  it('clear (a project switch): no rule, no timer', () => {
    focus.focus('trk-a', { pulse: true });
    focus.clear();
    expect(styleText()).toBe('');
    expect(focus.current()).toBeNull();
    expect(timers).toHaveLength(0);
  });

  it('touching another Compose row moves it there (no pulse); touching the focused row keeps it; a stray element is ignored', () => {
    const a = addRow('trk-a');
    const b = addRow('trk-b');
    const detach = focus.attachInteraction();
    focus.focus('trk-a', { pulse: true });
    runTimers();

    a.button.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(focus.current()).toBe('trk-a');

    b.button.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(focus.current()).toBe('trk-b');
    expect(styleText()).not.toContain('animation');
    expect(timers).toHaveLength(0);

    a.button.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); // the keyboard counts too
    expect(focus.current()).toBe('trk-a');

    const stray = document.createElement('div');
    stray.setAttribute('data-track-db-id', 'not-a-row');
    document.body.appendChild(stray);
    stray.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(focus.current()).toBe('trk-a');

    detach();
    b.button.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(focus.current()).toBe('trk-a');
  });
});

describe('guard: the real SDK TrackRow carries what the rule aims at', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('wrapper[data-track-db-id] > [data-testid="sdk-track-row"], a positioned row (the overlay is absolutely placed)', () => {
    render(
      <TrackRow
        track={{ id: 'eng-1', name: 'Bass', dbId: 'db-bass-1' }}
        runtimeState={{ muted: false, solo: false, volume: 0.75, pan: 0 }}
        drawerOpen={false}
        drawerTab="fx"
        onToggleDrawer={() => {}}
        onMuteToggle={() => {}}
        onSoloToggle={() => {}}
        onVolumeChange={() => {}}
        onPanChange={() => {}}
      />
    );
    const inner = matched(trackFocusCss('db-bass-1', false));
    expect(inner).toHaveLength(1);
    expect(inner[0].matches(TRACK_ROW_SELECTOR)).toBe(true);
    expect(inner[0].className).toContain('relative');
  });
});
