/**
 * A track row keeps its height (S-185): a new track's actions are compact icon
 * buttons (named, with tooltips) that never wrap or shrink; only the name and
 * a host's mute reason give way (ellipsis + tooltip). The same actions are in
 * the row menu, in words. jsdom has no layout, so the structure is asserted:
 * every fixed part is no-wrap and no-shrink, buttons are within the row.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ArrangementDoc, Op } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, type ArrangerTimelineProps } from '../editor/ArrangerTimeline';
import { DEFAULT_THEME } from '../theme';
import { applyAll, CATALOG, seeded, T, V } from './fixtures';

function setup(doc: ArrangementDoc, extra: Partial<ArrangerTimelineProps> = {}) {
  const onOps = vi.fn<(ops: Op[], label: string) => void>();
  const onReviewNewTrack = vi.fn();
  const utils = render(
    <ArrangerTimeline doc={doc} catalog={CATALOG} zoom={10} onOps={onOps} newTrackIds={[T('t_a_pad')]} onReviewNewTrack={onReviewNewTrack} {...extra} />
  );
  const row = (trackId: string) => utils.container.querySelector(`[data-sas-part="track"][data-track-id="${trackId}"]`) as HTMLElement;
  return { ...utils, onOps, onReviewNewTrack, row };
}

const carved = () => applyAll(seeded(), [{ op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '0011' } }]);
const px = (value: string) => Number(value.replace('px', ''));

describe('a row keeps its height', () => {
  it("a new track's actions are icon buttons: named, tooltipped, fixed size, never wrapping or shrinking", () => {
    const { row } = setup(carved());
    const pad = row('t_a_pad');
    const off = pad.querySelector('[data-sas-part="new-off-carved"]') as HTMLButtonElement;
    const reviewed = pad.querySelector('[data-sas-part="new-reviewed"]') as HTMLButtonElement;
    expect([off.getAttribute('aria-label'), off.textContent, off.title]).toEqual([
      'Turn off in arranged sections',
      '',
      'Turn this new track off in the sections you have already arranged (fresh drops keep it)',
    ]);
    expect(reviewed.getAttribute('aria-label')).toBe('Mark reviewed');
    for (const button of [off, reviewed]) {
      expect(px(button.style.height)).toBeLessThanOrEqual(DEFAULT_THEME.rowHeight - 4);
      expect(px(button.style.width)).toBeLessThanOrEqual(16);
    }
    // Every part but the name and a mute reason holds its size and never wraps.
    const fixed = [...pad.children].filter((el) => !['track-name', 'external-mute'].includes((el as HTMLElement).dataset.sasPart ?? '')) as HTMLElement[];
    expect(fixed.map((el) => el.dataset.sasPart)).toEqual(['stem-status', 'track-toggles', 'new-badge', 'new-off-carved', 'new-reviewed']);
    for (const el of fixed) expect([el.dataset.sasPart, el.style.flexShrink]).toEqual([el.dataset.sasPart, '0']);
    for (const el of fixed.slice(2)) expect([el.dataset.sasPart, el.style.whiteSpace]).toEqual([el.dataset.sasPart, 'nowrap']);
  });

  it('the name and a mute reason are what give way: ellipsis, with the full text as a tooltip', () => {
    const reason = 'muted in Compose — the host says why, at length';
    const { row } = setup(carved(), { externallyMuted: { [T('t_a_pad')]: reason } });
    for (const part of ['track-name', 'external-mute']) {
      const el = row('t_a_pad').querySelector(`[data-sas-part="${part}"]`) as HTMLElement;
      expect([part, el.style.minWidth !== '', el.style.overflow, el.style.textOverflow, el.style.whiteSpace]).toEqual([part, true, 'hidden', 'ellipsis', 'nowrap']);
    }
    expect((row('t_a_pad').querySelector('[data-sas-part="external-mute"]') as HTMLElement).title).toBe(reason);
  });

  it('the same actions, in words, in the row menu', () => {
    const { row, onOps, onReviewNewTrack } = setup(carved());
    fireEvent.contextMenu(row('t_a_pad'), { clientX: 20, clientY: 60 });
    expect([...screen.getByRole('menu', { name: 'pad1' }).querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)).toEqual([
      'Move up', // S-285
      'Move down',
      'Copy track ID',
      'Copy track name',
      'Turn off in arranged sections',
      'Mark reviewed',
      'Restore pad1',
    ]);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Turn off in arranged sections' }));
    expect(onOps).toHaveBeenLastCalledWith([{ op: 'set_layer_play', variantId: 'arr:v1', trackId: 't_a_pad', play: 'off' }], 'pad1 off in arranged sections');
    fireEvent.contextMenu(row('t_a_pad'), { clientX: 20, clientY: 60 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mark reviewed' }));
    expect(onReviewNewTrack).toHaveBeenCalledWith('t_a_pad');
  });
});
