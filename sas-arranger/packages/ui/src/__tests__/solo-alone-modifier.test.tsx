/**
 * "Solo alone" by platform (S-192 #8): Alt- or ⌘-click on macOS — where a
 * Ctrl-click is the context menu (checked in Chrome: mousedown, contextmenu,
 * mouseup, no click) — and Alt- or Ctrl-click elsewhere; the S tooltip says
 * which.
 */
import { fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Op } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline } from '../editor/ArrangerTimeline';
import { applyAll, CATALOG, seeded, T } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

function setup() {
  const onOps = vi.fn<(ops: Op[], label: string) => void>();
  // The bass is soloed, so "alone" is visible: it unsolos the bass first.
  const doc = applyAll(seeded(), [{ op: 'set_track_solo', trackId: T('t_a_bass'), soloed: true }]);
  const { container } = render(<ArrangerTimeline doc={doc} catalog={CATALOG} zoom={10} onOps={onOps} />);
  const solo = container.querySelector('[data-track-id="t_a_kick"] [data-sas-part="solo"]') as HTMLButtonElement;
  return { onOps, solo, label: () => onOps.mock.calls.at(-1)![1] };
}

describe('S: solo alone, by platform', () => {
  it('macOS: the tooltip says Alt- or ⌘-click; ⌘-click solos alone; a Ctrl-click is not a shortcut', () => {
    vi.stubGlobal('navigator', { ...navigator, platform: 'MacIntel' });
    const { solo, label } = setup();
    expect(solo.title).toBe('Solo · Alt- or ⌘-click: solo this track alone');
    fireEvent.click(solo, { metaKey: true });
    expect(label()).toBe('Solo kick1 alone');
    fireEvent.click(solo, { ctrlKey: true });
    expect(label()).toBe('Solo kick1');
  });

  it('elsewhere: the tooltip says Alt- or Ctrl-click; Ctrl-click solos alone', () => {
    vi.stubGlobal('navigator', { ...navigator, platform: 'Win32' });
    const { solo, label } = setup();
    expect(solo.title).toBe('Solo · Alt- or Ctrl-click: solo this track alone');
    fireEvent.click(solo, { ctrlKey: true });
    expect(label()).toBe('Solo kick1 alone');
    fireEvent.click(solo, { altKey: true });
    expect(label()).toBe('Solo kick1 alone');
  });
});
