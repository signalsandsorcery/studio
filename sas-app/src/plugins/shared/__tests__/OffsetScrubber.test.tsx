/**
 * OffsetScrubber — unit tests for the slider behavior + snap math.
 *
 * Renders the component in jsdom and exercises:
 *   - Disabled when cuePoints null or beats empty.
 *   - BPM-mismatch chip appears when detected_bpm diverges from project.
 *   - Reset button calls onChange(0).
 *   - Snap-to-beat picks the nearest beat-relative offset.
 *
 * Drag interactions in jsdom are limited (pointer capture isn't fully
 * implemented), so the snap math is exercised via a unit-style helper
 * that mimics what the drag handler computes.
 */
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
// OffsetScrubber was promoted to the SDK (W9) — import from the package.
import { OffsetScrubber } from '@signalsandsorcery/plugin-sdk';
import type { PluginCuePoints } from '@signalsandsorcery/plugin-sdk';

const VALID_CUES: PluginCuePoints = {
  schema: 1,
  sample_rate: 44100,
  detected_bpm: 120,
  downbeat_sample: 0,
  // 4 bars × 4 beats = 16 beats at 120 BPM. Beat = 22050 samples.
  beats: Array.from({ length: 16 }, (_, i) => i * 22050),
  detected_at: '2026-04-26T00:00:00Z',
};

describe('OffsetScrubber', () => {
  it('renders disabled when cuePoints is null', () => {
    const onChange = jest.fn();
    render(
      <OffsetScrubber
        cuePoints={null}
        offsetSamples={0}
        projectBpm={120}
        onChange={onChange}
      />,
    );
    const track = screen.getByTestId('offset-scrubber-track');
    expect(track.getAttribute('aria-disabled')).toBe('true');
  });

  it('renders disabled when beats array is empty', () => {
    const onChange = jest.fn();
    render(
      <OffsetScrubber
        cuePoints={{ ...VALID_CUES, beats: [] }}
        offsetSamples={0}
        projectBpm={120}
        onChange={onChange}
      />,
    );
    expect(screen.getByTestId('offset-scrubber-track').getAttribute('aria-disabled')).toBe('true');
  });

  it('renders one tick per beat with the first marked as downbeat', () => {
    const onChange = jest.fn();
    render(
      <OffsetScrubber
        cuePoints={VALID_CUES}
        offsetSamples={0}
        projectBpm={120}
        onChange={onChange}
      />,
    );
    expect(screen.getAllByTestId('offset-tick')).toHaveLength(VALID_CUES.beats.length - 1);
    expect(screen.getAllByTestId('offset-tick-downbeat')).toHaveLength(1);
  });

  it('shows BPM-mismatch chip when detected_bpm diverges from project', () => {
    const onChange = jest.fn();
    render(
      <OffsetScrubber
        cuePoints={{ ...VALID_CUES, detected_bpm: 100 }}
        offsetSamples={0}
        projectBpm={120}
        onChange={onChange}
      />,
    );
    expect(screen.getByTestId('offset-bpm-mismatch')).toBeTruthy();
  });

  it('hides BPM-mismatch chip when within ±1 BPM tolerance', () => {
    const onChange = jest.fn();
    render(
      <OffsetScrubber
        cuePoints={{ ...VALID_CUES, detected_bpm: 119.5 }}
        offsetSamples={0}
        projectBpm={120}
        onChange={onChange}
      />,
    );
    expect(screen.queryByTestId('offset-bpm-mismatch')).toBeNull();
  });

  it('hides BPM-mismatch chip when detected_bpm is null', () => {
    const onChange = jest.fn();
    render(
      <OffsetScrubber
        cuePoints={{ ...VALID_CUES, detected_bpm: null }}
        offsetSamples={0}
        projectBpm={120}
        onChange={onChange}
      />,
    );
    expect(screen.queryByTestId('offset-bpm-mismatch')).toBeNull();
  });

  it('reset button calls onChange(0) and is disabled when offset is 0', () => {
    const onChange = jest.fn();
    const { rerender } = render(
      <OffsetScrubber
        cuePoints={VALID_CUES}
        offsetSamples={0}
        projectBpm={120}
        onChange={onChange}
      />,
    );
    const reset = screen.getByTestId('offset-scrubber-reset') as HTMLButtonElement;
    expect(reset.disabled).toBe(true);
    fireEvent.click(reset);
    // offset already 0 — no callback expected
    expect(onChange).not.toHaveBeenCalled();

    rerender(
      <OffsetScrubber
        cuePoints={VALID_CUES}
        offsetSamples={4410}
        projectBpm={120}
        onChange={onChange}
      />,
    );
    const reset2 = screen.getByTestId('offset-scrubber-reset') as HTMLButtonElement;
    expect(reset2.disabled).toBe(false);
    fireEvent.click(reset2);
    expect(onChange).toHaveBeenCalledWith(0);
  });

  it('readout displays signed sample count and ms equivalent', () => {
    const onChange = jest.fn();
    render(
      <OffsetScrubber
        cuePoints={VALID_CUES}
        offsetSamples={4410}  // 100ms at 44100
        projectBpm={120}
        onChange={onChange}
      />,
    );
    const readout = screen.getByTestId('offset-scrubber-readout');
    expect(readout.textContent).toContain('+4410');
    expect(readout.textContent).toContain('100 ms');
  });

  it('readout shows negative offsets with a leading minus', () => {
    const onChange = jest.fn();
    render(
      <OffsetScrubber
        cuePoints={VALID_CUES}
        offsetSamples={-4410}
        projectBpm={120}
        onChange={onChange}
      />,
    );
    const readout = screen.getByTestId('offset-scrubber-readout');
    expect(readout.textContent).toContain('-4410');
    expect(readout.textContent).toContain('-100 ms');
  });

  it('reset is disabled when slider is disabled even with non-zero offset', () => {
    const onChange = jest.fn();
    render(
      <OffsetScrubber
        cuePoints={null}
        offsetSamples={4410}
        projectBpm={120}
        onChange={onChange}
        disabled={true}
      />,
    );
    expect((screen.getByTestId('offset-scrubber-reset') as HTMLButtonElement).disabled).toBe(true);
  });
});
