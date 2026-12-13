/**
 * The flash (S-199): what another device just changed — its sections and
 * rows — is outlined for a moment, then fades and is gone. A new key replays
 * it; unknown ids are ignored; without the prop nothing is styled at all, so
 * the desktop (which never passes it) is untouched.
 */
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { orderedInstances } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, FLASH_FADE_MS, FLASH_ON_MS, type ArrangerFlash } from '../editor/ArrangerTimeline';
import { CATALOG, seeded } from './fixtures';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup(flash: ArrangerFlash | null | undefined) {
  const doc = seeded();
  const utils = render(<ArrangerTimeline doc={doc} catalog={CATALOG} zoom={10} flash={flash} />);
  const instance = (id: string) => utils.container.querySelector(`[data-sas-part="instance"][data-instance-id="${id}"]`) as HTMLElement;
  const row = (id: string) => utils.container.querySelector(`[data-sas-part="track"][data-track-id="${id}"]`) as HTMLElement;
  const rerender = (next: ArrangerFlash | null | undefined) => utils.rerender(<ArrangerTimeline doc={doc} catalog={CATALOG} zoom={10} flash={next} />);
  return { doc, instance, row, rerender };
}

describe('flash', () => {
  it('outlines the changed sections and rows, fades, and is gone', () => {
    const doc = seeded();
    const [first, second] = orderedInstances(doc);
    const { instance, row } = setup({ instanceIds: [first.id], trackIds: ['t_a_kick' as never], key: 1 });
    expect(instance(first.id).dataset.flash).toBe('on');
    expect(instance(first.id).style.boxShadow).toContain('0 0 0 2px');
    expect(row('t_a_kick').dataset.flash).toBe('on');
    expect(row('t_a_kick').style.boxShadow).toContain('inset');
    expect(instance(second.id).dataset.flash).toBeUndefined();
    expect(row('t_a_bass').dataset.flash).toBeUndefined();
    act(() => void vi.advanceTimersByTime(FLASH_ON_MS));
    expect(instance(first.id).dataset.flash).toBe('fade');
    expect(instance(first.id).style.transition).toContain('box-shadow');
    act(() => void vi.advanceTimersByTime(FLASH_FADE_MS));
    expect(instance(first.id).dataset.flash).toBeUndefined();
    expect(instance(first.id).style.boxShadow).toBe('');
    expect(row('t_a_kick').style.boxShadow).toBe('');
  });

  it('a new key replays it; the same key does not; unknown ids are ignored', () => {
    const doc = seeded();
    const [first] = orderedInstances(doc);
    const { instance, rerender } = setup({ instanceIds: [first.id, 'gone' as never], key: 'a' });
    act(() => void vi.advanceTimersByTime(FLASH_ON_MS + FLASH_FADE_MS));
    expect(instance(first.id).dataset.flash).toBeUndefined();
    rerender({ instanceIds: [first.id], key: 'a' });
    expect(instance(first.id).dataset.flash).toBeUndefined();
    rerender({ instanceIds: [first.id], key: 'b' });
    expect(instance(first.id).dataset.flash).toBe('on');
  });

  it('without the prop (the desktop): no flash attribute and no outline style anywhere', () => {
    const { instance, row, doc } = setup(undefined);
    for (const inst of orderedInstances(doc)) {
      expect(instance(inst.id).dataset.flash).toBeUndefined();
      expect([instance(inst.id).style.boxShadow, instance(inst.id).style.transition]).toEqual(['', '']);
    }
    expect([row('t_a_kick').style.boxShadow, row('t_a_kick').style.transition]).toEqual(['', '']);
  });
});
