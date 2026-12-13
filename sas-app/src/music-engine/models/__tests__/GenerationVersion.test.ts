/**
 * Tests for GenerationVersion types, type guards, and parser
 */

import { describe, it, expect } from '@jest/globals';
import {
  isValidClipSpec,
  isValidGenerationContext,
  parseGenerationVersion,
} from '../GenerationVersion';
import type {
  GenerationVersion,
  GenerationParams,
  GenerationContext,
  ChordProgressionWithTiming,
  ConcurrentTrackInfo,
  ChordSegment,
  ChordWithTiming,
  GenerationVersionSummary,
  TweakGenerationRequest,
  ValidationResult,
} from '../GenerationVersion';
import type { ClipSpec, Note } from '../../../shared/types/midi-types';

// ---- Test Data Helpers ----

function makeValidClipSpec(): ClipSpec {
  return {
    meta: {
      role: 'bass',
      key: 'C',
      mode: 'major',
      bars: 4,
      time_signature: '4/4',
      swing: 0,
    },
    notes: [
      { start_qn: 0, dur_qn: 1, pitch: 60, vel: 100 },
      { start_qn: 1, dur_qn: 0.5, pitch: 64, vel: 80 },
    ],
  } as ClipSpec;
}

function makeValidGenerationContext(): GenerationContext {
  return {
    concurrentTracks: [],
    chordProgression: {
      key: { tonic: 'C', mode: 'major' },
      chordsWithTiming: [
        { symbol: 'C:maj7', startQn: 0, endQn: 4 },
      ],
    },
  };
}

function makeValidDbRow(): {
  id: string;
  track_id: string;
  version_number: number;
  prompt: string;
  generation_params: string;
  midi_data: string;
  midi_hash: string;
  preset_category: string | null;
  rfxchain_path: string | null;
  generation_context: string;
  created_at: string;
  is_current: number;
} {
  return {
    id: 'ver-001',
    track_id: 'track-abc',
    version_number: 1,
    prompt: 'Create a bass line',
    generation_params: JSON.stringify({
      bars: 4,
      density: 0.5,
      humanize: 0.3,
      velocity: 0.7,
    }),
    midi_data: JSON.stringify(makeValidClipSpec()),
    midi_hash: 'abc123hash',
    preset_category: 'Bass',
    rfxchain_path: '/path/to/fx.rfxchain',
    generation_context: JSON.stringify(makeValidGenerationContext()),
    created_at: '2025-06-15T12:00:00.000Z',
    is_current: 1,
  };
}

// ---- Tests ----

describe('isValidClipSpec', () => {
  it('should return true for a valid ClipSpec', () => {
    const spec = makeValidClipSpec();
    expect(isValidClipSpec(spec)).toBe(true);
  });

  it('should return true for ClipSpec with empty notes array', () => {
    const spec = makeValidClipSpec();
    spec.notes = [];
    expect(isValidClipSpec(spec)).toBe(true);
  });

  it('should return false for null', () => {
    expect(isValidClipSpec(null)).toBe(false);
  });

  it('should return false for undefined', () => {
    expect(isValidClipSpec(undefined)).toBe(false);
  });

  it('should return false for non-object', () => {
    expect(isValidClipSpec('string')).toBe(false);
    expect(isValidClipSpec(42)).toBe(false);
    expect(isValidClipSpec(true)).toBe(false);
  });

  it('should return false when meta is missing', () => {
    expect(isValidClipSpec({ notes: [] })).toBe(false);
  });

  it('should return false when notes is missing', () => {
    expect(isValidClipSpec({ meta: { role: 'bass' } })).toBe(false);
  });

  it('should return false when notes is not an array', () => {
    expect(isValidClipSpec({ meta: { role: 'bass' }, notes: 'not-array' })).toBe(false);
  });

  it('should return false when a note has invalid start_qn', () => {
    const spec = makeValidClipSpec();
    spec.notes = [{ start_qn: 'bad' as unknown as number, dur_qn: 1, pitch: 60, vel: 100 }];
    expect(isValidClipSpec(spec)).toBe(false);
  });

  it('should return false when a note has invalid dur_qn', () => {
    const spec = makeValidClipSpec();
    spec.notes = [{ start_qn: 0, dur_qn: null as unknown as number, pitch: 60, vel: 100 }];
    expect(isValidClipSpec(spec)).toBe(false);
  });

  it('should return false when a note has invalid pitch', () => {
    const spec = makeValidClipSpec();
    spec.notes = [{ start_qn: 0, dur_qn: 1, pitch: 'C4' as unknown as number, vel: 100 }];
    expect(isValidClipSpec(spec)).toBe(false);
  });

  it('should return false when a note has invalid vel', () => {
    const spec = makeValidClipSpec();
    spec.notes = [{ start_qn: 0, dur_qn: 1, pitch: 60, vel: undefined as unknown as number }];
    expect(isValidClipSpec(spec)).toBe(false);
  });

  it('should accept notes with optional chan field', () => {
    const spec = makeValidClipSpec();
    spec.notes = [{ start_qn: 0, dur_qn: 1, pitch: 60, vel: 100, chan: 1 }];
    expect(isValidClipSpec(spec)).toBe(true);
  });
});

describe('isValidGenerationContext', () => {
  it('should return true for valid GenerationContext', () => {
    const ctx = makeValidGenerationContext();
    expect(isValidGenerationContext(ctx)).toBe(true);
  });

  it('should return true for minimal valid context', () => {
    expect(isValidGenerationContext({
      concurrentTracks: [],
      chordProgression: { key: { tonic: 'C', mode: 'major' }, chordsWithTiming: [] },
    })).toBe(true);
  });

  it('should return false for null', () => {
    expect(isValidGenerationContext(null)).toBe(false);
  });

  it('should return false for undefined', () => {
    expect(isValidGenerationContext(undefined)).toBe(false);
  });

  it('should return false for non-object', () => {
    expect(isValidGenerationContext('string')).toBe(false);
    expect(isValidGenerationContext(123)).toBe(false);
  });

  it('should return false when concurrentTracks is not an array', () => {
    expect(isValidGenerationContext({
      concurrentTracks: 'not-array',
      chordProgression: {},
    })).toBe(false);
  });

  it('should return false when chordProgression is missing', () => {
    expect(isValidGenerationContext({
      concurrentTracks: [],
    })).toBe(false);
  });

  it('should return false when chordProgression is not an object', () => {
    expect(isValidGenerationContext({
      concurrentTracks: [],
      chordProgression: 'not-object',
    })).toBe(false);
  });

  it('should accept context with concurrent tracks', () => {
    const ctx: GenerationContext = {
      concurrentTracks: [
        {
          trackId: 'track-1',
          role: 'drums',
          presetCategory: 'Drums',
          notesByChord: [],
        },
      ],
      chordProgression: {
        key: { tonic: 'A', mode: 'minor' },
        chordsWithTiming: [
          { symbol: 'A:min', startQn: 0, endQn: 4 },
        ],
      },
    };
    expect(isValidGenerationContext(ctx)).toBe(true);
  });
});

describe('parseGenerationVersion', () => {
  it('should parse a valid database row', () => {
    const row = makeValidDbRow();
    const result = parseGenerationVersion(row);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.id).toBe('ver-001');
      expect(result.value.trackId).toBe('track-abc');
      expect(result.value.versionNumber).toBe(1);
      expect(result.value.prompt).toBe('Create a bass line');
      expect(result.value.midiHash).toBe('abc123hash');
      expect(result.value.presetCategory).toBe('Bass');
      expect(result.value.rfxchainPath).toBe('/path/to/fx.rfxchain');
      expect(result.value.isCurrent).toBe(true);
      expect(result.value.createdAt).toBeInstanceOf(Date);
    }
  });

  it('should parse generationParams correctly', () => {
    const row = makeValidDbRow();
    const result = parseGenerationVersion(row);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.generationParams).toEqual({
        bars: 4,
        density: 0.5,
        humanize: 0.3,
        velocity: 0.7,
      });
    }
  });

  it('should parse midiData as ClipSpec', () => {
    const row = makeValidDbRow();
    const result = parseGenerationVersion(row);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.midiData.meta.role).toBe('bass');
      expect(result.value.midiData.notes).toHaveLength(2);
    }
  });

  it('should parse generationContext correctly', () => {
    const row = makeValidDbRow();
    const result = parseGenerationVersion(row);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.generationContext.concurrentTracks).toEqual([]);
      expect(result.value.generationContext.chordProgression.key).toEqual({ tonic: 'C', mode: 'major' });
    }
  });

  it('should parse is_current=1 as true', () => {
    const row = makeValidDbRow();
    row.is_current = 1;
    const result = parseGenerationVersion(row);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.isCurrent).toBe(true);
    }
  });

  it('should parse is_current=0 as false', () => {
    const row = makeValidDbRow();
    row.is_current = 0;
    const result = parseGenerationVersion(row);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.isCurrent).toBe(false);
    }
  });

  it('should handle null preset_category', () => {
    const row = makeValidDbRow();
    row.preset_category = null;
    const result = parseGenerationVersion(row);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.presetCategory).toBeNull();
    }
  });

  it('should handle null rfxchain_path', () => {
    const row = makeValidDbRow();
    row.rfxchain_path = null;
    const result = parseGenerationVersion(row);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.rfxchainPath).toBeNull();
    }
  });

  it('should parse created_at as Date', () => {
    const row = makeValidDbRow();
    row.created_at = '2025-01-15T08:30:00.000Z';
    const result = parseGenerationVersion(row);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.createdAt.toISOString()).toBe('2025-01-15T08:30:00.000Z');
    }
  });

  it('should fallback to default generation_context when empty', () => {
    const row = makeValidDbRow();
    row.generation_context = '';
    const result = parseGenerationVersion(row);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.generationContext.concurrentTracks).toEqual([]);
      expect(result.value.generationContext.chordProgression.key).toEqual({ tonic: 'C', mode: 'major' });
    }
  });

  it('should fallback to empty object for empty generation_params', () => {
    const row = makeValidDbRow();
    row.generation_params = '';
    const result = parseGenerationVersion(row);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.generationParams).toEqual({});
    }
  });

  it('should return error for invalid midi_data JSON', () => {
    const row = makeValidDbRow();
    row.midi_data = '{not-valid-json}';
    const result = parseGenerationVersion(row);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Failed to parse');
    }
  });

  it('should return error for midi_data that is valid JSON but not a ClipSpec', () => {
    const row = makeValidDbRow();
    row.midi_data = JSON.stringify({ notAClipSpec: true });
    const result = parseGenerationVersion(row);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Invalid MIDI data');
    }
  });

  it('should return error for invalid generation_context JSON', () => {
    const row = makeValidDbRow();
    row.generation_context = '{broken json';
    const result = parseGenerationVersion(row);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Failed to parse');
    }
  });

  it('should return error for generation_context that is valid JSON but not GenerationContext', () => {
    const row = makeValidDbRow();
    // Valid JSON but missing required fields
    row.generation_context = JSON.stringify({ invalidField: true });
    const result = parseGenerationVersion(row);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Invalid generation context');
    }
  });

  it('should return error for midi_data with invalid notes', () => {
    const row = makeValidDbRow();
    row.midi_data = JSON.stringify({
      meta: { role: 'bass', key: 'C', mode: 'major', bars: 4, time_signature: '4/4', swing: 0 },
      notes: [{ start_qn: 'bad', dur_qn: 1, pitch: 60, vel: 100 }],
    });
    const result = parseGenerationVersion(row);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Invalid MIDI data');
    }
  });
});

describe('GenerationVersion interface compatibility', () => {
  it('should allow constructing a GenerationVersion object', () => {
    const version: GenerationVersion = {
      id: 'v1',
      trackId: 'track-1',
      versionNumber: 1,
      prompt: 'make a bass line',
      generationParams: { bars: 4, density: 0.5, humanize: 0.3, velocity: 0.7 },
      midiData: makeValidClipSpec(),
      midiHash: 'hash123',
      presetCategory: 'Bass',
      rfxchainPath: null,
      generationContext: makeValidGenerationContext(),
      createdAt: new Date(),
      isCurrent: true,
    };
    expect(version.id).toBe('v1');
    expect(version.isCurrent).toBe(true);
  });
});

describe('GenerationParams interface', () => {
  it('should allow constructing with required fields', () => {
    const params: GenerationParams = {
      bars: 4,
      density: 0.5,
      humanize: 0.3,
      velocity: 0.8,
    };
    expect(params.bars).toBe(4);
    expect(params.swing).toBeUndefined();
  });

  it('should allow optional swing', () => {
    const params: GenerationParams = {
      bars: 4,
      density: 0.5,
      humanize: 0.3,
      velocity: 0.8,
      swing: 0.6,
    };
    expect(params.swing).toBe(0.6);
  });
});

describe('GenerationVersionSummary interface', () => {
  it('should allow constructing a summary', () => {
    const summary: GenerationVersionSummary = {
      id: 'v1',
      versionNumber: 3,
      prompt: 'funky bass',
      presetCategory: 'Bass',
      createdAt: new Date('2025-01-01'),
      isCurrent: false,
      noteCount: 42,
    };
    expect(summary.noteCount).toBe(42);
    expect(summary.versionNumber).toBe(3);
  });
});

describe('TweakGenerationRequest interface', () => {
  it('should allow constructing a tweak request', () => {
    const request: TweakGenerationRequest = {
      trackId: 'track-abc',
      currentVersionNumber: 2,
      modificationRequest: 'make it busier',
    };
    expect(request.modificationRequest).toBe('make it busier');
  });
});

describe('ValidationResult type', () => {
  it('should represent success', () => {
    const result: ValidationResult<string> = { ok: true, value: 'hello' };
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBe('hello');
    }
  });

  it('should represent failure', () => {
    const result: ValidationResult<string> = { ok: false, error: 'something went wrong' };
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('something went wrong');
    }
  });

  it('should support custom error type', () => {
    const result: ValidationResult<number, { code: number; msg: string }> = {
      ok: false,
      error: { code: 404, msg: 'not found' },
    };
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(404);
    }
  });
});

describe('ChordWithTiming interface', () => {
  it('should allow constructing chord timing data', () => {
    const cwt: ChordWithTiming = {
      symbol: 'F:maj',
      startQn: 8,
      endQn: 12,
    };
    expect(cwt.symbol).toBe('F:maj');
    expect(cwt.endQn - cwt.startQn).toBe(4);
  });
});

describe('ConcurrentTrackInfo interface', () => {
  it('should allow constructing track info', () => {
    const info: ConcurrentTrackInfo = {
      trackId: 'track-drums',
      role: 'drums',
      presetCategory: 'Drums',
      notesByChord: [],
    };
    expect(info.role).toBe('drums');
    expect(info.notesByChord).toEqual([]);
  });

  it('should allow undefined role', () => {
    const info: ConcurrentTrackInfo = {
      trackId: 'track-x',
      role: undefined,
      presetCategory: null,
      notesByChord: [],
    };
    expect(info.role).toBeUndefined();
  });
});

describe('ChordSegment interface', () => {
  it('should allow constructing a chord segment with notes', () => {
    const segment: ChordSegment = {
      chord: 'C:maj7',
      chordRangeQn: [0, 4],
      notes: [
        { start_qn: 0, dur_qn: 1, pitch: 60, vel: 100 },
        { start_qn: 2, dur_qn: 0.5, pitch: 64, vel: 80 },
      ],
    };
    expect(segment.chord).toBe('C:maj7');
    expect(segment.chordRangeQn).toEqual([0, 4]);
    expect(segment.notes).toHaveLength(2);
  });
});
