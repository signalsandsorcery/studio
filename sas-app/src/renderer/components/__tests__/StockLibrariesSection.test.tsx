/**
 * Tests for Settings → Sample Library → "Shipped Libraries".
 *
 * The block answers "what's actually installed?" (variant, version, true
 * on-disk size from the install marker) and offers the compact→complete
 * upgrade, which is a plain full-replace install of the 'large' variant.
 */
import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { StockLibrariesSection } from '../Settings/StockLibrariesSection';

const GiB = 1024 ** 3;

const INSTRUMENT_CONFIG = {
  packId: 'sas-instrument-pack',
  expectedVersion: '3',
  displayName: 'Instrument Sample Library',
  sizeBytes: 26.6 * GiB,
  installedSizeBytes: 85 * GiB,
  variants: {
    large: { sizeBytes: 26.6 * GiB, installedSizeBytes: 85 * GiB },
    small: { sizeBytes: 2.7 * GiB, installedSizeBytes: 8.5 * GiB },
  },
};

const DRUM_CONFIG = {
  packId: 'sas-drum-pack',
  expectedVersion: '3',
  displayName: 'Drum Sample Library',
  sizeBytes: 1.3 * GiB,
  installedSizeBytes: 1.5 * GiB,
};

function mockPackApi(overrides: {
  installedByPack: Record<string, unknown | null>;
  startDownload?: jest.Mock;
}): { startDownload: jest.Mock } {
  const startDownload = overrides.startDownload ?? jest.fn().mockResolvedValue({ success: true });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    pack: {
      getAvailable: jest.fn().mockResolvedValue([INSTRUMENT_CONFIG, DRUM_CONFIG]),
      getInstalledInfo: jest
        .fn()
        .mockImplementation((packId: string) =>
          Promise.resolve(overrides.installedByPack[packId] ?? null),
        ),
      startDownload,
      onProgress: jest.fn().mockReturnValue(() => undefined),
    },
  };
  return { startDownload };
}

describe('StockLibrariesSection', () => {
  it('shows not-installed and installed states with variant + true on-disk size', async () => {
    mockPackApi({
      installedByPack: {
        'sas-instrument-pack': {
          packId: 'sas-instrument-pack',
          version: '3',
          variant: 'small',
          sizeBytesUncompressed: 8.5 * GiB,
          fileCount: 7894,
        },
        'sas-drum-pack': null,
      },
    });

    render(<StockLibrariesSection />);
    await waitFor(() => expect(screen.getByTestId('stock-pack-sas-instrument-pack')).toBeTruthy());

    const inst = screen.getByTestId('stock-pack-sas-instrument-pack');
    expect(inst.textContent).toContain('Compact');
    expect(inst.textContent).toContain('v3');
    expect(inst.textContent).toContain('8.5 GB');
    expect(inst.textContent).toContain('7,894 files');

    const drums = screen.getByTestId('stock-pack-sas-drum-pack');
    expect(drums.textContent).toContain('Not installed');
  });

  it('offers the upgrade only for a current compact install, and starts the large download', async () => {
    const { startDownload } = mockPackApi({
      installedByPack: {
        'sas-instrument-pack': { packId: 'sas-instrument-pack', version: '3', variant: 'small' },
        'sas-drum-pack': { packId: 'sas-drum-pack', version: '3', variant: 'large' },
      },
    });

    render(<StockLibrariesSection />);
    await waitFor(() => expect(screen.getByTestId('upgrade-pack-sas-instrument-pack')).toBeTruthy());

    // Complete installs (and packs without a small variant) get no upgrade button.
    expect(screen.queryByTestId('upgrade-pack-sas-drum-pack')).toBeNull();

    fireEvent.click(screen.getByTestId('upgrade-pack-sas-instrument-pack'));
    await waitFor(() => expect(startDownload).toHaveBeenCalledWith('sas-instrument-pack', 'large'));
  });

  it('does not offer the upgrade for a stale compact install (version gate first)', async () => {
    mockPackApi({
      installedByPack: {
        'sas-instrument-pack': { packId: 'sas-instrument-pack', version: '2', variant: 'small' },
        'sas-drum-pack': null,
      },
    });

    render(<StockLibrariesSection />);
    await waitFor(() => expect(screen.getByTestId('stock-pack-sas-instrument-pack')).toBeTruthy());
    expect(screen.queryByTestId('upgrade-pack-sas-instrument-pack')).toBeNull();
    expect(screen.getByTestId('stock-pack-sas-instrument-pack').textContent).toContain('v3 available');
  });
});
