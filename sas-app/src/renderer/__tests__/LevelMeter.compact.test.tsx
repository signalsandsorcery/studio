/**
 * Coverage for the LED-style LevelMeter used by the per-track strip meters.
 * Imports the SDK component SOURCE (the SDK has no test runner) and verifies:
 * the thin-strip contract (no numeric dB readout, CLIP badge kept), the
 * deterministic LED segment overlay, and the peak-hold marker.
 */
import { render, screen } from '@testing-library/react';
import { LevelMeter } from '../../../../sas-plugin-sdk/src/components/LevelMeter';

describe('LevelMeter compact mode', () => {
  it('hides the numeric dB readout in compact mode', () => {
    render(<LevelMeter compact active peakDb={-12} data-testid="m" />);
    // The bar wrapper renders (getByTestId throws if absent)...
    expect(screen.getByTestId('m')).toBeTruthy();
    // ...but no "N dB" / "—" readout text.
    expect(screen.queryByText(/dB$/)).toBeNull();
    expect(screen.queryByText('—')).toBeNull();
  });

  it('keeps the numeric dB readout in full (non-compact) mode', () => {
    render(<LevelMeter active peakDb={-12} data-testid="m" />);
    expect(screen.getByText(/-12 dB/)).toBeTruthy();
  });

  it('still surfaces the CLIP badge in compact mode', () => {
    render(<LevelMeter compact active peakDb={-1} clipped data-testid="m" />);
    expect(screen.getByText('CLIP')).toBeTruthy();
    expect(screen.getByTestId('m-clip')).toBeTruthy();
  });

  it('renders an empty bar (no readout) when inactive', () => {
    render(<LevelMeter compact active={false} peakDb={-120} data-testid="m" />);
    expect(screen.getByTestId('m')).toBeTruthy();
    expect(screen.queryByText(/dB$/)).toBeNull();
  });
});

describe('LevelMeter LED segments + peak-hold', () => {
  it('renders the deterministic LED segment overlay', () => {
    render(<LevelMeter compact active peakDb={-12} data-testid="m" />);
    expect(screen.getByTestId('m-segments')).toBeTruthy();
  });

  it('renders the peak-hold marker when the held peak is in range', () => {
    render(<LevelMeter compact active peakDb={-24} peakHoldDb={-6} data-testid="m" />);
    expect(screen.getByTestId('m-peak')).toBeTruthy();
  });

  it('omits the peak marker when no held peak is provided', () => {
    render(<LevelMeter compact active peakDb={-24} data-testid="m" />);
    expect(screen.queryByTestId('m-peak')).toBeNull();
  });

  it('omits the peak marker when the held peak is below the visible floor', () => {
    render(<LevelMeter compact active peakDb={-90} peakHoldDb={-90} data-testid="m" />);
    expect(screen.queryByTestId('m-peak')).toBeNull();
  });

  it('omits the peak marker when inactive', () => {
    render(<LevelMeter compact active={false} peakDb={-120} peakHoldDb={-6} data-testid="m" />);
    expect(screen.queryByTestId('m-peak')).toBeNull();
  });
});
