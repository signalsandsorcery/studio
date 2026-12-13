/**
 * Tests for FileLocationsSection — the read-only paths panel in Settings.
 *
 * Verifies it loads grouped paths, renders each entry with an Open button that
 * reveals the path, and that the Ableton "Clear Exports" button confirms,
 * clears, and refreshes.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import FileLocationsSection from '../FileLocationsSection';
import type { AppPathGroup } from '../../../shared/types/app-paths.types';

const SAMPLE_GROUPS: AppPathGroup[] = [
  {
    group: 'Ableton',
    entries: [
      { label: 'Export Folder', path: '/home/ableton/exports', exists: true, description: 'Staged here.' },
      { label: 'Extension Install Folder', path: '/home/ableton/ext', exists: false },
    ],
  },
  {
    group: 'Synth',
    entries: [{ label: 'SurgeXT Presets', path: '/home/surge', exists: true }],
  },
];

const mockGetPaths = jest.fn();
const mockReveal = jest.fn();
const mockClearExports = jest.fn();

const mockToast = {
  success: jest.fn(),
  error: jest.fn(),
  warning: jest.fn(),
  info: jest.fn(),
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGetPaths.mockResolvedValue(SAMPLE_GROUPS);
  mockReveal.mockResolvedValue({ success: true });
  mockClearExports.mockResolvedValue({ success: true, removed: 3 });

  Object.defineProperty(window, 'electronAPI', {
    value: {
      appPaths: {
        getPaths: mockGetPaths,
        reveal: mockReveal,
        clearAbletonExports: mockClearExports,
      },
    },
    writable: true,
  });
  Object.defineProperty(window, 'toast', { value: mockToast, writable: true });
});

describe('FileLocationsSection', () => {
  it('loads and renders grouped paths', async () => {
    render(<FileLocationsSection />);

    expect(await screen.findByText('Export Folder')).toBeTruthy();
    expect(screen.getByText('/home/ableton/exports')).toBeTruthy();
    expect(screen.getByText('SurgeXT Presets')).toBeTruthy();
    // Group headings render.
    expect(screen.getByText('Ableton')).toBeTruthy();
    expect(screen.getByText('Synth')).toBeTruthy();
    expect(mockGetPaths).toHaveBeenCalledTimes(1);
  });

  it('reveals a path when its Open button is clicked', async () => {
    render(<FileLocationsSection />);
    await screen.findByText('Export Folder');

    const openButtons = screen.getAllByText('Open');
    fireEvent.click(openButtons[0]);

    await waitFor(() => expect(mockReveal).toHaveBeenCalledWith('/home/ableton/exports'));
  });

  it('warns via toast when reveal fails', async () => {
    mockReveal.mockResolvedValue({ success: false, error: 'gone' });
    render(<FileLocationsSection />);
    await screen.findByText('Export Folder');

    fireEvent.click(screen.getAllByText('Open')[0]);

    await waitFor(() => expect(mockToast.warning).toHaveBeenCalled());
  });

  it('only shows Clear Exports on the Ableton group', async () => {
    render(<FileLocationsSection />);
    await screen.findByText('Export Folder');

    expect(screen.getAllByTestId('clear-ableton-exports-btn')).toHaveLength(1);
  });

  it('confirms, clears, and refreshes when Clear Exports is clicked', async () => {
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    render(<FileLocationsSection />);
    await screen.findByText('Export Folder');

    fireEvent.click(screen.getByTestId('clear-ableton-exports-btn'));

    await waitFor(() => expect(mockClearExports).toHaveBeenCalledTimes(1));
    expect(mockToast.success).toHaveBeenCalled();
    // Refresh: getPaths called once on mount + once after clearing.
    await waitFor(() => expect(mockGetPaths).toHaveBeenCalledTimes(2));
    confirmSpy.mockRestore();
  });

  it('does nothing when the clear confirmation is dismissed', async () => {
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(false);
    render(<FileLocationsSection />);
    await screen.findByText('Export Folder');

    fireEvent.click(screen.getByTestId('clear-ableton-exports-btn'));

    expect(mockClearExports).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });
});
