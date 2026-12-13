/**
 * UserSampleImportWizard — the post-import "use only my imported samples" option
 * (drums only) that disables the factory pack.
 *
 * Sibling to UserSampleImportWizard.test.tsx (which guards the role-mapping
 * dropdown); kept in a separate file so the two concerns don't entangle. Drives
 * the event-driven wizard through dialog → scan → review → commit → done, then
 * exercises the new choice panel.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { UserSampleImportWizard } from '../UserSampleImportWizard';
import { OPEN_SAMPLE_IMPORT_WIZARD_EVENT } from '../../../shared/constants/user-sample-import';
import type {
  UserSampleScanResult,
  UserSampleImportResult,
} from '../../../shared/types/user-samples.types';

const scanResult: UserSampleScanResult = {
  scanId: 's1',
  kind: 'drums',
  sourcePath: '/x/drums',
  groups: [
    {
      sourceFolder: 'kick',
      folderName: 'kick',
      suggestedRole: 'kick',
      suggestionSource: 'alias',
      fileCount: 3,
      totalBytes: 1000,
      duplicateCount: 0,
      exampleFilenames: ['k1.wav', 'k2.wav'],
    },
  ],
  validTargets: ['kick', 'snare-standard'],
  totalImportableFiles: 3,
  totalImportableBytes: 1000,
  skipped: { nonWavAudio: 0, nonWavFormats: [], other: 0 },
  suggestedPackName: 'My Drums',
};

const commitResult: UserSampleImportResult = {
  success: true,
  packId: 'user-drums-my-drums',
  slug: 'my-drums',
  displayName: 'My Drums',
  importedFiles: 3,
  skippedDuplicates: 0,
};

const mockInvoke = jest.fn();
const mockOnProgress = jest.fn(() => jest.fn());
const mockRelaunch = jest.fn();

Object.defineProperty(window, 'electronAPI', {
  value: {
    invoke: mockInvoke,
    pack: { onProgress: mockOnProgress },
    pluginManager: { relaunchApp: mockRelaunch },
  },
  writable: true,
});

function wireHappyPath(): void {
  mockInvoke.mockImplementation((channel: string) => {
    switch (channel) {
      case 'dialog:select-directory':
        return Promise.resolve('/x/drums');
      case 'user-samples:scan':
        return Promise.resolve({ success: true, result: scanResult });
      case 'user-samples:commit':
        return Promise.resolve(commitResult);
      case 'user-samples:disable-factory-pack':
        return Promise.resolve({ success: true, movedTo: '/x/sample-packs/drums-backup' });
      default:
        return Promise.resolve(undefined);
    }
  });
}

/** Open the wizard and run scan → review → commit so we land on the done step. */
async function reachDoneStep(): Promise<void> {
  render(<UserSampleImportWizard />);
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent(OPEN_SAMPLE_IMPORT_WIZARD_EVENT, { detail: { kind: 'drums' } }),
    );
  });
  // Review step renders the "Import 3" commit button (the role is pre-seeded,
  // so we never touch the mapping dropdown here).
  const importBtn = await screen.findByRole('button', { name: /Import 3/u });
  await act(async () => {
    fireEvent.click(importBtn);
  });
  // Done step renders the new drums-only choice panel.
  await waitFor(() => expect(screen.getByText('How should these be used?')).toBeTruthy());
}

describe('UserSampleImportWizard — factory-pack disable option', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    wireHappyPath();
  });

  it('offers the "use only my imported samples" choice after a drum import', async () => {
    await reachDoneStep();
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(2); // "alongside" (default) + "only mine"
    // No Apply button until "only mine" is selected.
    expect(screen.queryByRole('button', { name: /^Apply$/u })).toBeNull();
  });

  it('calls disable-factory-pack when "only mine" is chosen and applied', async () => {
    await reachDoneStep();
    const radios = screen.getAllByRole('radio');
    fireEvent.click(radios[1]); // "use only my imported samples"

    const applyBtn = await screen.findByRole('button', { name: /^Apply$/u });
    await act(async () => {
      fireEvent.click(applyBtn);
    });

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith('user-samples:disable-factory-pack', 'drums'),
    );
    // Confirmation + restart guidance appears.
    await waitFor(() => expect(screen.getByText(/Restart the app/u)).toBeTruthy());
  });

  it('does NOT disable the factory pack on the default "alongside" path', async () => {
    await reachDoneStep();
    // Leave the default selection; close via Done.
    fireEvent.click(screen.getByRole('button', { name: /^Done$/u }));
    expect(mockInvoke).not.toHaveBeenCalledWith(
      'user-samples:disable-factory-pack',
      expect.anything(),
    );
  });
});
