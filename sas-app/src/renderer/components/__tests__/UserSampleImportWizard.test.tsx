/**
 * UserSampleImportWizard — the "Import as" role-mapping column.
 *
 * Regression guard for the native-<select> flash-close bug: the mapping column
 * must use the DOM-based CustomSelect (immune to the performance-deck repaints
 * that dismiss a macOS native popup), and selecting a role through it must
 * drive the wizard's planned-files accounting exactly as the old <select> did.
 */

import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { UserSampleImportWizard } from '../UserSampleImportWizard';
import { OPEN_SAMPLE_IMPORT_WIZARD_EVENT } from '../../../shared/constants/user-sample-import';
import type { UserSampleScanResult } from '../../../shared/types/user-samples.types';

const SCAN: UserSampleScanResult = {
  scanId: 'scan-1',
  kind: 'drums',
  sourcePath: '/packs/MyKit',
  validTargets: ['kicks', 'snares', 'hats', 'bass'],
  totalImportableFiles: 12,
  totalImportableBytes: 3000,
  suggestedPackName: 'MyKit',
  skipped: { nonWavAudio: 0, nonWavFormats: [], other: 0 },
  groups: [
    {
      sourceFolder: 'Kicks',
      folderName: 'Kicks',
      suggestedRole: 'kicks',
      suggestionSource: 'substring',
      fileCount: 6,
      totalBytes: 1000,
      duplicateCount: 0,
      exampleFilenames: [],
    },
    {
      sourceFolder: 'Misc',
      folderName: 'Misc',
      suggestedRole: null,
      suggestionSource: 'none',
      fileCount: 6,
      totalBytes: 2000,
      duplicateCount: 0,
      exampleFilenames: [],
    },
  ],
};

function mockElectronAPI(): void {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    invoke: jest.fn((channel: string) => {
      if (channel === 'dialog:select-directory') return Promise.resolve('/packs/MyKit');
      if (channel === 'user-samples:scan') return Promise.resolve({ success: true, result: SCAN });
      return Promise.resolve({ success: true });
    }),
    pack: { onProgress: jest.fn(() => jest.fn()) },
  };
}

/** Fire the open event and wait for the review table to mount. */
async function openToReview(): Promise<void> {
  window.dispatchEvent(
    new CustomEvent(OPEN_SAMPLE_IMPORT_WIZARD_EVENT, { detail: { kind: 'drums' } }),
  );
  await screen.findByRole('button', { name: 'Import folder Kicks as' });
}

describe('UserSampleImportWizard — role mapping dropdowns', () => {
  beforeEach(() => {
    mockElectronAPI();
  });

  it('renders a CustomSelect (not a native <select>) per folder, seeded with the suggested role', async () => {
    const { container } = render(<UserSampleImportWizard />);
    await openToReview();

    // The fix: no OS-drawn <select> anywhere in the mapping table.
    expect(container.querySelector('select')).toBeNull();

    // Suggested role seeds the dropdown; an unmapped folder shows "— skip —".
    expect(
      screen.getByRole('button', { name: 'Import folder Kicks as' }).textContent,
    ).toContain('kicks');
    expect(
      screen.getByRole('button', { name: 'Import folder Misc as' }).textContent,
    ).toContain('— skip —');
  });

  it('names what was left out, and what came in cut short', async () => {
    render(<UserSampleImportWizard />);
    await openToReview();
    const { invoke } = (window as unknown as { electronAPI: { invoke: jest.Mock } }).electronAPI;
    invoke.mockResolvedValue({ success: true, importedFiles: 5, displayName: 'Kit', unreadable: ['"a.flac" is damaged.'], notes: ['"b.wav" is shorter than its header says.'] });
    fireEvent.click(screen.getByRole('button', { name: /^Import \d+|^Import$/ }));
    expect((await screen.findByRole('alert')).textContent).toBe('Left out, because they could not be read:"a.flac" is damaged.');
    expect(screen.getByRole('status').textContent).toBe('Imported, but look at these:"b.wav" is shorter than its header says.');
  });

  it('mapping an unmapped folder through the dropdown updates the planned-files footer', async () => {
    render(<UserSampleImportWizard />);
    await openToReview();

    // Only the seeded "Kicks" folder counts initially: 6 files → 1 folder.
    expect(screen.getByText(/6\s*files.*1\s*folder/)).toBeTruthy();

    // Map "Misc" → snares via the custom dropdown.
    fireEvent.click(screen.getByRole('button', { name: 'Import folder Misc as' }));
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: 'snares' }));

    // Both folders now planned: 12 files → 2 folders.
    expect(screen.getByText(/12\s*files.*2\s*folders/)).toBeTruthy();
  });
});
