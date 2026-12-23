/**
 * SamplePicker Component
 *
 * An inline component for browsing and selecting samples from the library.
 * Displays filtered samples with search and category filtering.
 * Uses context-aware filtering (BPM, key, chords) with null-tolerance.
 * Supports ±10 BPM range with time-stretch annotation for near-match samples.
 */

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { GiMusicSpell } from 'react-icons/gi';
import type { DbSample, SampleCategory } from '../../shared/types/sample-library.types';
import { plainError } from '../../shared/plain-error';

export interface SampleFilter {
  bpm?: number;
  key?: { tonic: string; mode?: string };
  chords?: string[];
  category?: SampleCategory;
  searchQuery?: string;
}

/** Selection options passed alongside a sample pick */
export interface SampleSelectOptions {
  needsTimeStretch: boolean;
}

export interface SamplePickerProps {
  /** Current scene filter context for smart filtering */
  filter?: SampleFilter;
  /** Called when a sample is selected */
  onSelect: (sample: DbSample, options: SampleSelectOptions) => void;
  /** Called when picker is cancelled/closed */
  onCancel: () => void;
}

/** A sample annotated with whether it needs time-stretching */
interface AnnotatedSample {
  sample: DbSample;
  needsTimeStretch: boolean;
}

/** BPM tolerance for exact match (no stretch needed) — only exact BPM match skips stretching */
const BPM_EXACT_TOLERANCE = 0;
/** BPM tolerance for near match (stretch needed) */
const BPM_STRETCH_TOLERANCE = 10;

const CATEGORIES: Array<{ value: SampleCategory | 'all'; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'drums', label: 'Drums' },
  { value: 'bass', label: 'Bass' },
  { value: 'synth', label: 'Synth' },
  { value: 'keys', label: 'Keys' },
  { value: 'guitar', label: 'Guitar' },
  { value: 'vocal', label: 'Vocal' },
  { value: 'fx', label: 'FX' },
  { value: 'perc', label: 'Perc' },
  { value: 'other', label: 'Other' },
];

export const SamplePicker: React.FC<SamplePickerProps> = ({
  filter,
  onSelect,
  onCancel,
}) => {
  const [samples, setSamples] = useState<DbSample[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<SampleCategory | 'all'>('all');
  const [useContextFilter, setUseContextFilter] = useState(true);

  const hasContextFilter = Boolean(filter && (filter.bpm || filter.key));

  // Load samples from backend
  const loadSamples = useCallback(async (): Promise<void> => {
    setIsLoading(true);
    setError(null);

    try {
      const result = await window.electronAPI.invoke('sample-library:get-all') as {
        success: boolean;
        samples?: DbSample[];
        error?: string;
      };
      if (result.success && result.samples) {
        setSamples(result.samples);
      } else {
        setError(plainError(result.error, 'The samples could not be read. Try again.'));
      }
    } catch (err) {
      setError(plainError(err, 'The samples could not be read. Try again.'));
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSamples();
  }, [loadSamples]);

  // Filter samples based on search query, category, and context filter
  // Returns annotated samples with time-stretch info
  const filteredAnnotated = useMemo((): AnnotatedSample[] => {
    const results: AnnotatedSample[] = [];

    for (const sample of samples) {
      // Search query filter
      if (searchQuery.trim()) {
        const query = searchQuery.toLowerCase();
        if (!sample.filename.toLowerCase().includes(query)) {
          continue;
        }
      }

      // Category filter
      if (selectedCategory !== 'all' && sample.category !== selectedCategory) {
        continue;
      }

      // Context filters (BPM/key) only apply when toggle is ON
      if (useContextFilter && filter?.bpm !== undefined && sample.bpm !== null) {
        const bpmDiff = Math.abs(sample.bpm - filter.bpm);

        if (bpmDiff <= BPM_EXACT_TOLERANCE) {
          // Exact match (within ±2 BPM) - no stretch needed
          results.push({ sample, needsTimeStretch: false });
        } else if (bpmDiff <= BPM_STRETCH_TOLERANCE) {
          // Near match (within ±10 BPM) - needs time stretch
          results.push({ sample, needsTimeStretch: true });
        } else {
          // Too far - filtered out
          continue;
        }
      } else {
        // No BPM filter active, or sample has null BPM - passes through
        results.push({ sample, needsTimeStretch: false });
      }
    }

    // Sort perfect matches (no time stretch) before near matches
    results.sort((a: AnnotatedSample, b: AnnotatedSample): number => {
      if (a.needsTimeStretch === b.needsTimeStretch) return 0;
      return a.needsTimeStretch ? 1 : -1;
    });

    return results;
  }, [samples, searchQuery, selectedCategory, filter, useContextFilter]);

  // Handle sample selection with time-stretch annotation
  const handleSelect = useCallback(
    (annotated: AnnotatedSample): void => {
      onSelect(annotated.sample, { needsTimeStretch: annotated.needsTimeStretch });
    },
    [onSelect]
  );

  // Format sample info for display
  const formatSampleInfo = (sample: DbSample): string => {
    const info: string[] = [];
    if (sample.bpm) info.push(`${sample.bpm} BPM`);
    if (sample.keyTonic) {
      info.push(`${sample.keyTonic}${sample.keyMode ? ` ${sample.keyMode}` : ''}`);
    }
    if (sample.durationSeconds) {
      info.push(`${sample.durationSeconds.toFixed(1)}s`);
    }
    return info.join(' | ');
  };

  return (
    <div
      data-testid="sample-picker"
      className="flex flex-col bg-sas-panel-alt rounded-sm border border-sas-border"
    >
      {/* Header with search, context toggle, and close */}
      <div className="flex items-center gap-2 p-2 border-b border-sas-border">
        <input
          type="text"
          data-testid="sample-search-input"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Search samples..."
          className="sas-input flex-1 px-2 py-1 text-xs"
          autoFocus
        />
        {hasContextFilter && (
          <button
            data-testid="context-filter-toggle"
            onClick={() => setUseContextFilter((prev: boolean) => !prev)}
            className={`px-2 py-0.5 text-[10px] rounded-sm border transition-colors whitespace-nowrap ${
              useContextFilter
                ? 'bg-sas-accent text-sas-bg border-sas-accent'
                : 'bg-sas-panel text-sas-muted border-sas-border hover:text-sas-text hover:border-sas-accent'
            }`}
            title={useContextFilter ? 'Filtering by scene BPM (±10 BPM) - click to show all' : 'Showing all samples - click to filter by scene BPM'}
          >
            Match scene
          </button>
        )}
        <button
          data-testid="sample-picker-close"
          onClick={onCancel}
          className="text-sas-muted hover:text-sas-text px-2 py-1 text-xs"
          title="Cancel"
        >
          Cancel
        </button>
      </div>

      {/* Category filter tabs */}
      <div className="flex gap-1 p-2 border-b border-sas-border overflow-x-auto">
        {CATEGORIES.map(({ value, label }) => (
          <button
            key={value}
            data-testid={`category-filter-${value}`}
            onClick={() => setSelectedCategory(value)}
            className={`px-2 py-0.5 text-[10px] rounded-sm transition-colors whitespace-nowrap ${
              selectedCategory === value
                ? 'bg-sas-accent text-sas-bg'
                : 'bg-sas-panel text-sas-muted hover:text-sas-text hover:bg-sas-border'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Context filter info - only shown when toggle is ON */}
      {hasContextFilter && useContextFilter && (
        <div className="px-2 py-1 text-[10px] text-sas-muted/60 border-b border-sas-border">
          Filtering by:{' '}
          {filter?.bpm && (
            <span className="text-sas-accent">
              {filter.bpm} BPM <span className="text-sas-muted/40">(±{BPM_STRETCH_TOLERANCE})</span>
            </span>
          )}
        </div>
      )}

      {/* Sample list */}
      <div
        className="flex-1 overflow-y-auto max-h-64 p-1"
        data-testid="sample-list"
      >
        {isLoading ? (
          <div className="flex items-center justify-center py-8 text-sas-muted text-xs">
            Loading samples...
          </div>
        ) : error ? (
          <div className="flex items-center justify-center py-8 text-sas-danger text-xs">
            {error}
          </div>
        ) : filteredAnnotated.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-8 text-sas-muted text-xs">
            <span>No samples found</span>
            {samples.length === 0 && (
              <span className="mt-1 text-[10px]">
                Import samples using the Import button
              </span>
            )}
          </div>
        ) : (
          <div className="space-y-1">
            {filteredAnnotated.map((annotated: AnnotatedSample) => (
              <button
                key={annotated.sample.id}
                data-testid={`sample-item-${annotated.sample.id}`}
                onClick={() => handleSelect(annotated)}
                className="w-full flex items-center gap-2 p-2 rounded-sm bg-sas-panel hover:bg-sas-border transition-colors text-left"
              >
                <div className="w-5 h-5 flex items-center justify-center flex-shrink-0">
                  <GiMusicSpell size={14} className="text-purple-400" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-xs text-sas-text truncate" title={annotated.sample.filename}>
                    {annotated.sample.filename}
                  </div>
                  <div className="text-[10px] text-sas-muted/60 truncate">
                    {formatSampleInfo(annotated.sample) || 'No metadata'}
                  </div>
                </div>
                {annotated.needsTimeStretch && (
                  <span
                    data-testid={`time-stretch-badge-${annotated.sample.id}`}
                    className="text-[9px] text-amber-400 uppercase px-1 py-0.5 bg-amber-400/10 rounded whitespace-nowrap"
                  >
                    Time Stretched
                  </span>
                )}
                {annotated.sample.category && (
                  <span className="text-[9px] text-sas-muted/40 uppercase px-1 py-0.5 bg-sas-bg rounded">
                    {annotated.sample.category}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Footer with count */}
      <div className="px-2 py-1 border-t border-sas-border text-[10px] text-sas-muted/60">
        {filteredAnnotated.length} of {samples.length} samples
      </div>
    </div>
  );
};

export default SamplePicker;
