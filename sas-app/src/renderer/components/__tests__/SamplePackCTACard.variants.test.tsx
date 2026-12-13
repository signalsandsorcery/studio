/**
 * Tests for the SDK SamplePackCTACard's size-variant support (SDK 2.49.0):
 * when the host publishes a compact variant the card offers Compact +
 * Complete downloads (compact leads), each labeled with download AND on-disk
 * sizes; without variants it renders the single classic button.
 *
 * Lives here (not the SDK repo) for the same reason as SamplePackCTACard.test.tsx:
 * the SDK has no jest/testing-library setup, so we test the built package.
 */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { SamplePackCTACard, type SamplePackCardInfo } from '@signalsandsorcery/plugin-sdk';
import type { PluginHost } from '@signalsandsorcery/plugin-sdk';

const GiB = 1024 ** 3;

const VARIANT_PACK: SamplePackCardInfo = {
  packId: 'sas-instrument-pack',
  displayName: 'Instrument Sample Library',
  description: '28 categories of instruments',
  sizeBytes: 26.6 * GiB,
  installedSizeBytes: 85 * GiB,
  variants: {
    large: { sizeBytes: 26.6 * GiB, installedSizeBytes: 85 * GiB },
    small: { sizeBytes: 2.7 * GiB, installedSizeBytes: 8.5 * GiB },
  },
};

function makeHost(): { host: PluginHost; startDownload: jest.Mock } {
  const startDownload = jest.fn().mockResolvedValue({ success: true });
  const host = {
    startSamplePackDownload: startDownload,
    onSamplePackProgress: jest.fn().mockReturnValue(() => undefined),
  } as unknown as PluginHost;
  return { host, startDownload };
}

describe('SamplePackCTACard — size variants', () => {
  it('offers Compact and Complete when a small variant is published', () => {
    const { host } = makeHost();
    render(<SamplePackCTACard host={host} pack={VARIANT_PACK} status="missing" />);

    const compact = screen.getByTestId('download-pack-button-sas-instrument-pack-small');
    const complete = screen.getByTestId('download-pack-button-sas-instrument-pack-large');
    // Both sizes visible on each option: download AND on-disk.
    expect(compact.textContent).toContain('Compact');
    expect(compact.textContent).toContain('2.7 GB download');
    expect(compact.textContent).toContain('~8.5 GB on disk');
    expect(complete.textContent).toContain('Complete');
    expect(complete.textContent).toContain('26.6 GB download');
    expect(complete.textContent).toContain('~85.0 GB on disk');
  });

  it('starts the chosen variant download', () => {
    const { host, startDownload } = makeHost();
    render(<SamplePackCTACard host={host} pack={VARIANT_PACK} status="missing" />);

    fireEvent.click(screen.getByTestId('download-pack-button-sas-instrument-pack-small'));
    expect(startDownload).toHaveBeenCalledWith('sas-instrument-pack', 'small');

    fireEvent.click(screen.getByTestId('download-pack-button-sas-instrument-pack-large'));
    expect(startDownload).toHaveBeenCalledWith('sas-instrument-pack', 'large');
  });

  it('renders the single classic button when no small variant is published', () => {
    const { host, startDownload } = makeHost();
    const noVariants: SamplePackCardInfo = {
      packId: 'sas-drum-pack',
      displayName: 'Drum Sample Library',
      description: 'Drums',
      sizeBytes: 1.3 * GiB,
    };
    render(<SamplePackCTACard host={host} pack={noVariants} status="missing" />);

    const button = screen.getByTestId('download-pack-button-sas-drum-pack');
    expect(button.textContent).toContain('Download Drum Sample Library');
    fireEvent.click(button);
    expect(startDownload).toHaveBeenCalledWith('sas-drum-pack');
  });
});
