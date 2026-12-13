/**
 * Coverage for the SDK piano-roll's load-time auto-framing — the pure
 * `centerScrollTop` helper and the viewport-centering effect it drives. The
 * autoFit window already contains every note vertically; this makes sure the
 * scroll position lands on the cluster instead of stranding a low melody at the
 * bottom of the pitch range. Exercises the shipped @signalsandsorcery/plugin-sdk
 * dist exactly as the drum / instrument / synth Edit tabs do.
 *
 * jsdom note: clientHeight reads 0, so the effect falls back to SCROLL_MAX_H
 * (150) — making the expected scrollTop deterministic. ROW_HEIGHT is 12 and the
 * default window is [36,84] → 49 rows → gridHeight 588 → maxScroll 438.
 */
import React, { useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { PianoRollEditor, centerScrollTop } from '@signalsandsorcery/plugin-sdk';
import type { PluginMidiNote } from '@signalsandsorcery/plugin-sdk';

describe('centerScrollTop (pure helper)', () => {
  // Default editor geometry: window [36,84] = 49 rows, 150px viewport.
  const HI = 84;
  const ROWS = 49;
  const VH = 150;

  it('returns 0 when there are no notes', () => {
    expect(centerScrollTop([], HI, ROWS, VH)).toBe(0);
  });

  it('scrolls a low cluster down so it sits mid-viewport', () => {
    // median 48 → row center (84-48)*12+6 = 438 → 438 - 75 = 363.
    expect(centerScrollTop([48, 48, 48], HI, ROWS, VH)).toBe(363);
  });

  it('clamps to the top (0) when the cluster is already near the top', () => {
    expect(centerScrollTop([80], HI, ROWS, VH)).toBe(0);
  });

  it('clamps to the bottom (maxScroll) when the cluster is near the bottom', () => {
    // maxScroll = 49*12 - 150 = 438.
    expect(centerScrollTop([36], HI, ROWS, VH)).toBe(438);
  });

  it('targets the MEDIAN, so a lone outlier does not drag the frame', () => {
    const withOutlier = centerScrollTop([50, 50, 50, 50, 100], HI, ROWS, VH);
    const clusterOnly = centerScrollTop([50], HI, ROWS, VH);
    expect(withOutlier).toBe(clusterOnly); // outlier ignored — both center on 50
  });

  it('averages the two middle pitches for an even count', () => {
    // median of [48,52] = 50 → (84-50)*12+6 = 414 → 414-75 = 339.
    expect(centerScrollTop([48, 52], HI, ROWS, VH)).toBe(339);
  });
});

describe('PianoRollEditor — load-time auto-framing', () => {
  const note = (pitch: number): PluginMidiNote => ({
    pitch,
    startBeat: 0,
    durationBeats: 1,
    velocity: 100,
    channel: 0,
  });

  function Harness({
    initial,
    loadTo,
  }: {
    initial: PluginMidiNote[];
    loadTo?: PluginMidiNote[];
  }): React.ReactElement {
    const [notes, setNotes] = useState<PluginMidiNote[]>(initial);
    return (
      <>
        {loadTo && (
          <button type="button" data-testid="load-notes" onClick={() => setNotes(loadTo)} />
        )}
        <PianoRollEditor notes={notes} onChange={setNotes} bars={4} bpm={120} snap={1} />
      </>
    );
  }

  const scrollTop = (): number => screen.getByTestId('sdk-pr-scroll').scrollTop;

  it('centers a low cluster on mount (no manual scroll needed)', () => {
    render(<Harness initial={[note(47), note(48), note(49)]} />); // median 48
    expect(scrollTop()).toBe(363);
  });

  it('leaves a high cluster pinned to the top', () => {
    render(<Harness initial={[note(79), note(80), note(81)]} />); // median 80
    expect(scrollTop()).toBe(0);
  });

  it('frames notes that arrive after mount (lazy Edit-tab load)', () => {
    render(<Harness initial={[]} loadTo={[note(47), note(48), note(49)]} />);
    expect(scrollTop()).toBe(0); // nothing to frame yet
    fireEvent.click(screen.getByTestId('load-notes'));
    expect(scrollTop()).toBe(363); // re-armed → centers when notes appear
  });

  it('re-frames the cluster after an octave shift', () => {
    render(<Harness initial={[note(47), note(48), note(49)]} />);
    expect(scrollTop()).toBe(363);
    fireEvent.click(screen.getByTestId('sdk-pr-octave-up')); // +12 → median 60
    expect(scrollTop()).toBe(219); // (84-60)*12+6 - 75 = 219
  });
});
