/**
 * Unit tests for SamplePicker component
 *
 * Tests cover:
 * - Loading and displaying samples
 * - Search functionality
 * - Category filtering
 * - Sample selection
 * - Cancel button
 * - Empty and error states
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SamplePicker, SamplePickerProps, SampleSelectOptions } from '../SamplePicker';
import type { DbSample } from '../../../shared/types/sample-library.types';

// Mock window.electronAPI
const mockInvoke = jest.fn();
Object.defineProperty(window, 'electronAPI', {
  value: {
    invoke: mockInvoke,
  },
  writable: true,
});

// Helper to create a mock sample
function createMockSample(overrides: Partial<DbSample> = {}): DbSample {
  return {
    id: 'sample-1',
    filename: 'kick_120.wav',
    storageFilename: 'abc-123.wav',
    filePath: '/samples/drums/kick_120.wav',
    originalPath: null,
    fileSizeBytes: 1024,
    durationSeconds: 4.0,
    durationBars: 2.0,
    bpm: 120,
    keyTonic: 'C',
    keyMode: 'minor',
    chords: null,
    barsPerChord: null,
    timeSignature: { numerator: 4, denominator: 4 },
    category: 'drums',
    tags: null,
    md5Hash: 'abc123def456',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

// Helper to create default props
function createDefaultProps(overrides: Partial<SamplePickerProps> = {}): SamplePickerProps {
  return {
    onSelect: jest.fn(),
    onCancel: jest.fn(),
    ...overrides,
  };
}

describe('SamplePicker', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockInvoke.mockResolvedValue({
      success: true,
      samples: [
        createMockSample({ id: 'sample-1', filename: 'kick.wav', category: 'drums', bpm: 120 }),
        createMockSample({ id: 'sample-2', filename: 'snare.wav', category: 'drums', bpm: 120 }),
        createMockSample({ id: 'sample-3', filename: 'bass_line.wav', category: 'bass', bpm: 90 }),
        createMockSample({ id: 'sample-4', filename: 'pad_ambient.wav', category: 'synth', bpm: null }),
      ],
    });
  });

  describe('rendering', () => {
    it('renders with the correct test ID', async () => {
      render(<SamplePicker {...createDefaultProps()} />);

      await waitFor(() => {
        expect(screen.getByTestId('sample-picker')).toBeTruthy();
      });
    });

    it('renders search input', async () => {
      render(<SamplePicker {...createDefaultProps()} />);

      await waitFor(() => {
        expect(screen.getByTestId('sample-search-input')).toBeTruthy();
      });
    });

    it('renders close/cancel button', async () => {
      render(<SamplePicker {...createDefaultProps()} />);

      await waitFor(() => {
        expect(screen.getByTestId('sample-picker-close')).toBeTruthy();
      });
    });

    it('renders category filter buttons', async () => {
      render(<SamplePicker {...createDefaultProps()} />);

      await waitFor(() => {
        expect(screen.getByTestId('category-filter-all')).toBeTruthy();
        expect(screen.getByTestId('category-filter-drums')).toBeTruthy();
        expect(screen.getByTestId('category-filter-bass')).toBeTruthy();
        expect(screen.getByTestId('category-filter-synth')).toBeTruthy();
      });
    });

    it('renders sample list container', async () => {
      render(<SamplePicker {...createDefaultProps()} />);

      await waitFor(() => {
        expect(screen.getByTestId('sample-list')).toBeTruthy();
      });
    });
  });

  describe('loading samples', () => {
    it('shows loading state initially', () => {
      // Don't resolve the promise yet
      mockInvoke.mockReturnValue(new Promise(() => {}));
      render(<SamplePicker {...createDefaultProps()} />);

      expect(screen.getByText('Loading samples...')).toBeTruthy();
    });

    it('loads and displays samples', async () => {
      render(<SamplePicker {...createDefaultProps()} />);

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-sample-1')).toBeTruthy();
        expect(screen.getByTestId('sample-item-sample-2')).toBeTruthy();
        expect(screen.getByTestId('sample-item-sample-3')).toBeTruthy();
      });
    });

    it('shows error message when loading fails', async () => {
      mockInvoke.mockResolvedValue({
        success: false,
        error: 'Database connection failed',
      });

      render(<SamplePicker {...createDefaultProps()} />);

      await waitFor(() => {
        expect(screen.getByText('Database connection failed')).toBeTruthy();
      });
    });

    it('shows empty state when no samples', async () => {
      mockInvoke.mockResolvedValue({
        success: true,
        samples: [],
      });

      render(<SamplePicker {...createDefaultProps()} />);

      await waitFor(() => {
        expect(screen.getByText('No samples found')).toBeTruthy();
      });
    });
  });

  describe('search functionality', () => {
    it('filters samples by search query', async () => {
      render(<SamplePicker {...createDefaultProps()} />);

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-sample-1')).toBeTruthy();
      });

      const searchInput = screen.getByTestId('sample-search-input');
      fireEvent.change(searchInput, { target: { value: 'kick' } });

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-sample-1')).toBeTruthy();
        expect(screen.queryByTestId('sample-item-sample-2')).toBeNull();
        expect(screen.queryByTestId('sample-item-sample-3')).toBeNull();
      });
    });

    it('search is case insensitive', async () => {
      render(<SamplePicker {...createDefaultProps()} />);

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-sample-1')).toBeTruthy();
      });

      const searchInput = screen.getByTestId('sample-search-input');
      fireEvent.change(searchInput, { target: { value: 'KICK' } });

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-sample-1')).toBeTruthy();
      });
    });

    it('shows no results message when search has no matches', async () => {
      render(<SamplePicker {...createDefaultProps()} />);

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-sample-1')).toBeTruthy();
      });

      const searchInput = screen.getByTestId('sample-search-input');
      fireEvent.change(searchInput, { target: { value: 'nonexistent' } });

      await waitFor(() => {
        expect(screen.getByText('No samples found')).toBeTruthy();
      });
    });
  });

  describe('category filtering', () => {
    it('filters samples by category when clicking category button', async () => {
      render(<SamplePicker {...createDefaultProps()} />);

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-sample-1')).toBeTruthy();
      });

      // Click bass category
      fireEvent.click(screen.getByTestId('category-filter-bass'));

      await waitFor(() => {
        expect(screen.queryByTestId('sample-item-sample-1')).toBeNull(); // drums
        expect(screen.queryByTestId('sample-item-sample-2')).toBeNull(); // drums
        expect(screen.getByTestId('sample-item-sample-3')).toBeTruthy(); // bass
      });
    });

    it('shows all samples when "All" category is selected', async () => {
      render(<SamplePicker {...createDefaultProps()} />);

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-sample-1')).toBeTruthy();
      });

      // First filter by drums
      fireEvent.click(screen.getByTestId('category-filter-drums'));

      await waitFor(() => {
        expect(screen.queryByTestId('sample-item-sample-3')).toBeNull();
      });

      // Then click All
      fireEvent.click(screen.getByTestId('category-filter-all'));

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-sample-1')).toBeTruthy();
        expect(screen.getByTestId('sample-item-sample-3')).toBeTruthy();
      });
    });
  });

  describe('sample selection', () => {
    it('calls onSelect when a sample is clicked', async () => {
      const onSelect = jest.fn();
      render(<SamplePicker {...createDefaultProps({ onSelect })} />);

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-sample-1')).toBeTruthy();
      });

      fireEvent.click(screen.getByTestId('sample-item-sample-1'));

      expect(onSelect).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'sample-1',
          filename: 'kick.wav',
        }),
        expect.objectContaining({
          needsTimeStretch: false,
        })
      );
    });
  });

  describe('cancel functionality', () => {
    it('calls onCancel when cancel button is clicked', async () => {
      const onCancel = jest.fn();
      render(<SamplePicker {...createDefaultProps({ onCancel })} />);

      await waitFor(() => {
        expect(screen.getByTestId('sample-picker-close')).toBeTruthy();
      });

      fireEvent.click(screen.getByTestId('sample-picker-close'));

      expect(onCancel).toHaveBeenCalled();
    });
  });

  describe('context filter display', () => {
    it('displays BPM filter context by default (toggle ON)', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120 },
          })}
        />
      );

      await waitFor(() => {
        expect(screen.getByText('120 BPM')).toBeTruthy();
      });
    });

    it('does not display key filter context (key filtering disabled)', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120, key: { tonic: 'D', mode: 'major' } },
          })}
        />
      );

      await waitFor(() => {
        expect(screen.getByText('120 BPM')).toBeTruthy();
      });
      // Key info should not be displayed
      expect(screen.queryByText('D major')).toBeNull();
    });
  });

  describe('sample count display', () => {
    it('shows filtered count out of total', async () => {
      render(<SamplePicker {...createDefaultProps()} />);

      await waitFor(() => {
        expect(screen.getByText('4 of 4 samples')).toBeTruthy();
      });
    });

    it('updates count when filtering', async () => {
      render(<SamplePicker {...createDefaultProps()} />);

      await waitFor(() => {
        expect(screen.getByText('4 of 4 samples')).toBeTruthy();
      });

      fireEvent.click(screen.getByTestId('category-filter-drums'));

      await waitFor(() => {
        expect(screen.getByText('2 of 4 samples')).toBeTruthy();
      });
    });
  });

  describe('context filter functionality - BPM filtering (±10 BPM, NULL-TOLERANT)', () => {
    beforeEach(() => {
      mockInvoke.mockResolvedValue({
        success: true,
        samples: [
          createMockSample({ id: 'bpm-120', filename: 'kick.wav', bpm: 120 }),
          createMockSample({ id: 'bpm-121', filename: 'snare.wav', bpm: 121 }),
          createMockSample({ id: 'bpm-115', filename: 'hat.wav', bpm: 115 }),
          createMockSample({ id: 'bpm-90', filename: 'bass.wav', bpm: 90 }),
          createMockSample({ id: 'bpm-null', filename: 'fx.wav', bpm: null }),
        ],
      });
    });

    it('auto-filters by BPM (±10 range) by default (filter ON)', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120 },
          })}
        />
      );

      await waitFor(() => {
        // ±2 exact match: bpm-120, bpm-121
        expect(screen.getByTestId('sample-item-bpm-120')).toBeTruthy();
        expect(screen.getByTestId('sample-item-bpm-121')).toBeTruthy();
        // ±10 stretch range: bpm-115 (5 away, needs stretch)
        expect(screen.getByTestId('sample-item-bpm-115')).toBeTruthy();
        // Null BPM passes
        expect(screen.getByTestId('sample-item-bpm-null')).toBeTruthy();
        // 90 BPM is 30 away - excluded
        expect(screen.queryByTestId('sample-item-bpm-90')).toBeNull();
        expect(screen.getByText('4 of 5 samples')).toBeTruthy();
      });
    });

    it('includes samples with exact BPM match (no stretch badge)', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120 },
          })}
        />
      );

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-bpm-120')).toBeTruthy();
        // Exact match should NOT have time-stretch badge
        expect(screen.queryByTestId('time-stretch-badge-bpm-120')).toBeNull();
      });
    });

    it('shows TIME STRETCHED badge for near-match samples (±3-10 BPM)', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120 },
          })}
        />
      );

      await waitFor(() => {
        // bpm-115 is 5 away - needs stretch
        expect(screen.getByTestId('sample-item-bpm-115')).toBeTruthy();
        expect(screen.getByTestId('time-stretch-badge-bpm-115')).toBeTruthy();
      });
    });

    it('lists perfect matches before time-stretched samples', async () => {
      // Provide samples in an order where a stretch sample comes before an exact match
      // Only exact BPM match (120) is a perfect match; 119 needs stretch (1 BPM off)
      mockInvoke.mockResolvedValue({
        success: true,
        samples: [
          createMockSample({ id: 'stretch-115', filename: 'aaa_first.wav', bpm: 115 }),
          createMockSample({ id: 'exact-120', filename: 'zzz_last.wav', bpm: 120 }),
          createMockSample({ id: 'stretch-125', filename: 'bbb_second.wav', bpm: 125 }),
          createMockSample({ id: 'stretch-119', filename: 'ccc_third.wav', bpm: 119 }),
        ],
      });

      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120 },
          })}
        />
      );

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-exact-120')).toBeTruthy();
        expect(screen.getByTestId('sample-item-stretch-119')).toBeTruthy();
        expect(screen.getByTestId('sample-item-stretch-115')).toBeTruthy();
        expect(screen.getByTestId('sample-item-stretch-125')).toBeTruthy();
      });

      // Get all sample items in rendered order
      const sampleList = screen.getByTestId('sample-list');
      const buttons = sampleList.querySelectorAll('button[data-testid^="sample-item-"]');
      const ids = Array.from(buttons).map((b: Element) => b.getAttribute('data-testid'));

      // Perfect match (exact-120) should come before stretch matches
      const exactIdx = ids.indexOf('sample-item-exact-120');
      const stretchIds = ids.filter((id: string | null) => id?.includes('stretch'));
      const firstStretchIdx = ids.indexOf(stretchIds[0]!);

      expect(exactIdx).toBeLessThan(firstStretchIdx);
    });

    it('shows stretch badge for any non-zero BPM difference', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120 },
          })}
        />
      );

      await waitFor(() => {
        // bpm-121 is 1 away - needs stretch (any non-zero difference triggers stretch)
        expect(screen.getByTestId('sample-item-bpm-121')).toBeTruthy();
        expect(screen.queryByTestId('time-stretch-badge-bpm-121')).not.toBeNull();
      });
    });

    it('excludes samples with BPM >10 away', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120 },
          })}
        />
      );

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-bpm-120')).toBeTruthy();
      });

      // 90 BPM is 30 away - excluded
      expect(screen.queryByTestId('sample-item-bpm-90')).toBeNull();
    });

    it('includes samples with null BPM (NULL-TOLERANT)', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120 },
          })}
        />
      );

      await waitFor(() => {
        // Null BPM should pass through (one-shots, FX, unanalyzed)
        expect(screen.getByTestId('sample-item-bpm-null')).toBeTruthy();
        // Null BPM should not have stretch badge
        expect(screen.queryByTestId('time-stretch-badge-bpm-null')).toBeNull();
      });
    });

    it('passes needsTimeStretch option when selecting a stretch-needed sample', async () => {
      const onSelect = jest.fn();
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120 },
            onSelect,
          })}
        />
      );

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-bpm-115')).toBeTruthy();
      });

      fireEvent.click(screen.getByTestId('sample-item-bpm-115'));

      expect(onSelect).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'bpm-115' }),
        expect.objectContaining({ needsTimeStretch: true })
      );
    });

    it('passes needsTimeStretch: false for exact match sample', async () => {
      const onSelect = jest.fn();
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120 },
            onSelect,
          })}
        />
      );

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-bpm-120')).toBeTruthy();
      });

      fireEvent.click(screen.getByTestId('sample-item-bpm-120'));

      expect(onSelect).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'bpm-120' }),
        expect.objectContaining({ needsTimeStretch: false })
      );
    });
  });

  describe('context filter functionality - Key filtering (NULL-TOLERANT)', () => {
    beforeEach(() => {
      mockInvoke.mockResolvedValue({
        success: true,
        samples: [
          createMockSample({ id: 'key-c-minor', filename: 'pad1.wav', keyTonic: 'C', keyMode: 'minor' }),
          createMockSample({ id: 'key-c-major', filename: 'pad2.wav', keyTonic: 'C', keyMode: 'major' }),
          createMockSample({ id: 'key-d-minor', filename: 'pad3.wav', keyTonic: 'D', keyMode: 'minor' }),
          createMockSample({ id: 'key-null', filename: 'drums.wav', keyTonic: null, keyMode: null }),
        ],
      });
    });

    it('includes samples with matching key tonic', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { key: { tonic: 'C' } },
          })}
        />
      );

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-key-c-minor')).toBeTruthy();
        expect(screen.getByTestId('sample-item-key-c-major')).toBeTruthy();
      });
    });

    it('includes samples with null key (NULL-TOLERANT)', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { key: { tonic: 'C' } },
          })}
        />
      );

      await waitFor(() => {
        // Null key should pass through (null-tolerant behavior)
        expect(screen.getByTestId('sample-item-key-null')).toBeTruthy();
      });
    });

    it('does not exclude samples by key (key filtering disabled)', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { key: { tonic: 'C' } },
          })}
        />
      );

      await waitFor(() => {
        // All samples should be visible since key filtering is disabled
        expect(screen.getByTestId('sample-item-key-c-minor')).toBeTruthy();
        expect(screen.getByTestId('sample-item-key-c-major')).toBeTruthy();
        expect(screen.getByTestId('sample-item-key-d-minor')).toBeTruthy();
        expect(screen.getByTestId('sample-item-key-null')).toBeTruthy();
        expect(screen.getByText('4 of 4 samples')).toBeTruthy();
      });
    });
  });

  describe('context filter functionality - Combined BPM and Key', () => {
    beforeEach(() => {
      mockInvoke.mockResolvedValue({
        success: true,
        samples: [
          createMockSample({ id: 'match-both', filename: 'perfect.wav', bpm: 120, keyTonic: 'C', keyMode: 'minor' }),
          createMockSample({ id: 'match-bpm-null-key', filename: 'drums.wav', bpm: 120, keyTonic: null, keyMode: null }),
          createMockSample({ id: 'wrong-bpm', filename: 'slow.wav', bpm: 90, keyTonic: 'C', keyMode: 'minor' }),
          createMockSample({ id: 'wrong-key', filename: 'other.wav', bpm: 120, keyTonic: 'D', keyMode: 'minor' }),
          createMockSample({ id: 'null-bpm', filename: 'fx.wav', bpm: null, keyTonic: 'C', keyMode: 'minor' }),
        ],
      });
    });

    it('applies BPM filter only (key filter disabled) when both provided', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120, key: { tonic: 'C' } },
          })}
        />
      );

      await waitFor(() => {
        // BPM=120 matches (exact, within ±2)
        expect(screen.getByTestId('sample-item-match-both')).toBeTruthy();
        // BPM=120 matches, key irrelevant
        expect(screen.getByTestId('sample-item-match-bpm-null-key')).toBeTruthy();
        // BPM=120 matches, key=D passes (key filtering disabled)
        expect(screen.getByTestId('sample-item-wrong-key')).toBeTruthy();
        // Null BPM passes (null-tolerant)
        expect(screen.getByTestId('sample-item-null-bpm')).toBeTruthy();
      });

      // Wrong BPM (90) - 30 away, outside ±10 range
      expect(screen.queryByTestId('sample-item-wrong-bpm')).toBeNull();
    });

    it('shows correct count with BPM-only filter when key also provided', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120, key: { tonic: 'C' } },
          })}
        />
      );

      await waitFor(() => {
        // match-both, match-bpm-null-key, wrong-key, and null-bpm pass; only wrong-bpm excluded
        expect(screen.getByText('4 of 5 samples')).toBeTruthy();
      });
    });
  });

  describe('context filter toggle ("Match scene" button)', () => {
    beforeEach(() => {
      mockInvoke.mockResolvedValue({
        success: true,
        samples: [
          createMockSample({ id: 'bpm-120', filename: 'kick.wav', bpm: 120 }),
          createMockSample({ id: 'bpm-90', filename: 'bass.wav', bpm: 90 }),
          createMockSample({ id: 'bpm-null', filename: 'fx.wav', bpm: null }),
        ],
      });
    });

    it('shows "Match scene" toggle when filter has BPM', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120 },
          })}
        />
      );

      await waitFor(() => {
        expect(screen.getByTestId('context-filter-toggle')).toBeTruthy();
        expect(screen.getByTestId('context-filter-toggle').textContent).toBe('Match scene');
      });
    });

    it('does not show toggle when no filter is provided', async () => {
      render(<SamplePicker {...createDefaultProps()} />);

      await waitFor(() => {
        expect(screen.getByTestId('sample-list')).toBeTruthy();
      });

      expect(screen.queryByTestId('context-filter-toggle')).toBeNull();
    });

    it('applies BPM filter by default (toggle ON)', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120 },
          })}
        />
      );

      await waitFor(() => {
        // Only exact BPM match and null BPM visible by default
        expect(screen.getByTestId('sample-item-bpm-120')).toBeTruthy();
        expect(screen.getByTestId('sample-item-bpm-null')).toBeTruthy();
        // BPM 90 filtered out
        expect(screen.queryByTestId('sample-item-bpm-90')).toBeNull();
        expect(screen.getByText('2 of 3 samples')).toBeTruthy();
      });
    });

    it('shows all samples when toggle is clicked OFF', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120 },
          })}
        />
      );

      await waitFor(() => {
        expect(screen.getByTestId('context-filter-toggle')).toBeTruthy();
      });

      // Click toggle to disable context filtering
      fireEvent.click(screen.getByTestId('context-filter-toggle'));

      await waitFor(() => {
        // All samples should be visible now
        expect(screen.getByTestId('sample-item-bpm-120')).toBeTruthy();
        expect(screen.getByTestId('sample-item-bpm-90')).toBeTruthy();
        expect(screen.getByTestId('sample-item-bpm-null')).toBeTruthy();
        expect(screen.getByText('3 of 3 samples')).toBeTruthy();
      });
    });

    it('shows "Filtering by:" indicator by default (toggle ON)', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120 },
          })}
        />
      );

      await waitFor(() => {
        expect(screen.getByText('120 BPM')).toBeTruthy();
      });
    });

    it('hides "Filtering by:" indicator when toggle is clicked OFF', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120 },
          })}
        />
      );

      await waitFor(() => {
        expect(screen.getByText('120 BPM')).toBeTruthy();
      });

      // Click toggle to disable
      fireEvent.click(screen.getByTestId('context-filter-toggle'));

      await waitFor(() => {
        expect(screen.queryByText('120 BPM')).toBeNull();
      });
    });

    it('re-applies filter when toggle is clicked back ON', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { bpm: 120 },
          })}
        />
      );

      await waitFor(() => {
        expect(screen.getByTestId('context-filter-toggle')).toBeTruthy();
      });

      // Toggle OFF
      fireEvent.click(screen.getByTestId('context-filter-toggle'));

      await waitFor(() => {
        expect(screen.getByTestId('sample-item-bpm-90')).toBeTruthy();
      });

      // Toggle back ON
      fireEvent.click(screen.getByTestId('context-filter-toggle'));

      await waitFor(() => {
        expect(screen.queryByTestId('sample-item-bpm-90')).toBeNull();
        expect(screen.getByTestId('sample-item-bpm-120')).toBeTruthy();
      });
    });

    it('does not show toggle when filter has no BPM or key', async () => {
      render(
        <SamplePicker
          {...createDefaultProps({
            filter: { category: 'drums' },
          })}
        />
      );

      await waitFor(() => {
        expect(screen.getByTestId('sample-list')).toBeTruthy();
      });

      expect(screen.queryByTestId('context-filter-toggle')).toBeNull();
    });
  });
});
