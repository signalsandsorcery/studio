/**
 * Ids a user can get at (S-180, D-075) and Restore track (S-181, D-076): the
 * full name + id on each row (tooltip, a ⧉ on hover, the row's menu with its
 * header), sections' names and ids from their menu, the notice's full text —
 * copied through the host's onCopy, else the clipboard with a calm notice;
 * and the row menu's "Restore kick1": ONE batch (the contract's
 * restoreTrackOps), disabled when there's nothing to restore. Copying never
 * edits, so read-only still copies; restoring is an edit.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { applyOps, canonicalJson, copyRegion, restoreTrackOps, type ArrangementDoc, type Op } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, type ArrangerTimelineProps } from '../editor/ArrangerTimeline';
import { CATALOG, seeded, T, V } from './fixtures';

function setup(initial: ArrangementDoc, extra: Partial<ArrangerTimelineProps> = {}) {
  const edits: Array<{ ops: Op[]; label: string }> = [];
  const current = { doc: initial };
  const onCopy = vi.fn();
  function Host(): JSX.Element {
    const [doc, setDoc] = useState(initial);
    return (
      <ArrangerTimeline
        doc={doc}
        catalog={CATALOG}
        zoom={10}
        onOps={(ops, label) => {
          const result = applyOps(doc, ops, { catalog: CATALOG });
          expect(result.dropped).toEqual([]);
          edits.push({ ops, label });
          current.doc = result.doc!;
          setDoc(result.doc!);
        }}
        onCopy={onCopy}
        {...extra}
      />
    );
  }
  const utils = render(<Host />);
  const row = (trackId: string) => utils.container.querySelector(`[data-sas-part="track"][data-track-id="${trackId}"]`) as HTMLElement;
  const copyButton = (trackId: string) => row(trackId).querySelector('[data-sas-part="copy-track-id"]') as HTMLButtonElement;
  const instance = (id: string) => utils.container.querySelector(`[data-instance-id="${id}"]`) as HTMLElement;
  const items = (menu: HTMLElement) => [...menu.querySelectorAll('[role="menuitem"]')] as HTMLButtonElement[];
  return { ...utils, edits, current, onCopy, row, copyButton, instance, items };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a track row', () => {
  it('its name carries the full name and id; ⧉ shows on hover and copies the exact id', () => {
    const { row, copyButton, onCopy } = setup(seeded());
    expect((row('t_a_kick').children[1] as HTMLElement).title).toBe('kick1 · t_a_kick');
    expect(row('t_a_kick').textContent).toBe('kick1MS'); // the ⧉ is an icon: no text in the row
    expect(copyButton('t_a_kick').style.opacity).toBe('0');
    fireEvent.pointerEnter(row('t_a_kick'));
    expect(copyButton('t_a_kick').style.opacity).toBe('1');
    fireEvent.click(copyButton('t_a_kick'));
    expect(onCopy).toHaveBeenCalledWith('t_a_kick', 'track-id');
    fireEvent.pointerLeave(row('t_a_kick'));
    expect(copyButton('t_a_kick').style.opacity).toBe('0');
  });

  it('right-click: a menu headed by the full name and id (selectable) — Copy track ID, Copy track name', () => {
    const { row, items, onCopy, container } = setup(seeded());
    fireEvent.contextMenu(row('t_b_lead'), { clientX: 20, clientY: 40 });
    const menu = screen.getByRole('menu', { name: 'lead1' });
    const header = menu.querySelector('[data-sas-part="menu-header"]') as HTMLElement;
    expect([header.textContent, header.style.userSelect]).toEqual(['lead1 · t_b_lead', 'text']);
    // S-285: its place in its scene group comes first.
    expect(items(menu).map((b) => b.textContent)).toEqual(['Move up', 'Move down', 'Copy track ID', 'Copy track name', 'Restore lead1']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy track name' }));
    expect(onCopy).toHaveBeenCalledWith('lead1', 'track-name');
    expect(container.querySelector('[data-sas-part="track-menu"]')).toBeNull(); // chosen: closed
  });
});

describe('a section', () => {
  it('its tooltip has its id; its menu copies its name and its id', () => {
    const { instance, onCopy } = setup(seeded());
    expect(instance('arr:i2').title).toContain('\nID arr:i2');
    fireEvent.contextMenu(instance('arr:i2'), { clientX: 200, clientY: 5 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy section name' }));
    expect(onCopy).toHaveBeenLastCalledWith('chorus', 'section-name');
    fireEvent.contextMenu(instance('arr:i2'), { clientX: 200, clientY: 5 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy section ID' }));
    expect(onCopy).toHaveBeenLastCalledWith('arr:i2', 'section-id');
  });
});

describe('without onCopy: the clipboard', () => {
  it('copies, and says so in the notice (which has no copy button of its own)', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const { copyButton, container } = setup(seeded(), { onCopy: undefined });
    await act(async () => {
      fireEvent.click(copyButton('t_a_kick'));
    });
    expect(writeText).toHaveBeenCalledWith('t_a_kick');
    expect(screen.getByRole('status').textContent).toBe('Copied track ID');
    expect(container.querySelector('[data-sas-part="copy-notice"]')).toBeNull();
  });

  it('refused: the notice says so and shows the text, selectable, to copy by hand', async () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: () => Promise.reject(new Error('denied')) } });
    const { copyButton } = setup(seeded(), { onCopy: undefined });
    await act(async () => {
      fireEvent.click(copyButton('t_a_kick'));
    });
    const status = screen.getByRole('status');
    expect([status.textContent, status.style.userSelect]).toEqual(['Couldn’t copy — select it here: t_a_kick', 'text']);
  });
});

describe('the notice', () => {
  it('has a ⧉ that copies its full text; hovering it holds it; it hides 4 s after the pointer leaves', () => {
    vi.useFakeTimers();
    const onNotice = vi.fn();
    const clipboard = copyRegion(seeded(), CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 1, toBar: 2 }] });
    const { container, onCopy } = setup(seeded(), { onNotice, clipboard });
    // A paste with nowhere to land: the notice explains.
    fireEvent.keyDown(container.querySelector('[data-sas-part="arranger"]') as HTMLElement, { key: 'v', metaKey: true });
    const text = onNotice.mock.calls.at(-1)![0] as string;
    expect(screen.getByRole('status').textContent).toBe(text);
    const notice = container.querySelector('[data-sas-part="notice"]') as HTMLElement;
    fireEvent.click(notice.querySelector('[data-sas-part="copy-notice"]') as HTMLElement);
    expect(onCopy).toHaveBeenCalledWith(text, 'notice');
    fireEvent.pointerEnter(notice);
    act(() => {
      vi.advanceTimersByTime(9000);
    });
    expect(screen.queryByRole('status')).not.toBeNull();
    fireEvent.pointerLeave(notice);
    act(() => {
      vi.advanceTimersByTime(4100);
    });
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('Restore track', () => {
  const EDITED = (): ArrangementDoc =>
    applyOps(
      seeded(),
      [
        { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '0011' } },
        { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -6 },
        { op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_a_kick'), play: 'on' },
        { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_bass'), gainDb: -3 },
      ],
      { catalog: CATALOG }
    ).doc!;

  it('one batch — the contract’s restoreTrackOps — labelled "Restore kick1"; the row is the seed’s again; then it is disabled', () => {
    const { row, edits, current } = setup(EDITED());
    fireEvent.contextMenu(row('t_a_kick'), { clientX: 20, clientY: 40 });
    const restore = screen.getByRole('menuitem', { name: 'Restore kick1' }) as HTMLButtonElement;
    expect(restore.disabled).toBe(false);
    expect(restore.title).toMatch(/every section of its scene/);
    fireEvent.click(restore);
    expect(edits).toEqual([{ ops: restoreTrackOps(EDITED(), CATALOG, T('t_a_kick')), label: 'Restore kick1' }]);
    expect(Object.values(current.doc.variants).some((v) => 't_a_kick' in v.layers)).toBe(false);
    expect(current.doc.variants[V('arr:v1')].layers[T('t_a_bass')]).toEqual({ gainDb: -3 });
    fireEvent.contextMenu(row('t_a_kick'), { clientX: 20, clientY: 40 });
    expect((screen.getByRole('menuitem', { name: 'Restore kick1' }) as HTMLButtonElement).disabled).toBe(true);
    expect(canonicalJson(current.doc.variants[V('arr:v2')].layers)).toBe(canonicalJson(seeded().variants[V('arr:v2')].layers));
  });

  it('read-only (or the capability off): copying works, Restore is not offered', () => {
    const ro = setup(EDITED(), { readOnly: true });
    fireEvent.contextMenu(ro.row('t_a_kick'), { clientX: 20, clientY: 40 });
    expect(ro.items(screen.getByRole('menu', { name: 'kick1' })).map((b) => b.textContent)).toEqual(['Copy track ID', 'Copy track name']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy track ID' }));
    expect(ro.onCopy).toHaveBeenCalledWith('t_a_kick', 'track-id');
    ro.unmount();
    const off = setup(EDITED(), { capabilities: { restore: false } });
    fireEvent.contextMenu(off.row('t_a_kick'), { clientX: 20, clientY: 40 });
    expect(screen.queryByRole('menuitem', { name: 'Restore kick1' })).toBeNull();
  });
});
