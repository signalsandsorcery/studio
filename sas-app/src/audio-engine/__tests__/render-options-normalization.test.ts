/**
 * Tests for PerformanceDeckRenderOptions normalization fields
 *
 * Validates that the TypeScript interface correctly accepts and passes through
 * normalization parameters (normaliseByRMS, normaliseToLevelDb) to the C++ engine.
 * These tests ensure type safety and default behavior for the RMS normalization
 * and brick-wall limiter feature.
 */

import { describe, it, expect } from '@jest/globals';
import type { PerformanceDeckRenderOptions } from '../engine-client';

describe('PerformanceDeckRenderOptions normalization fields', () => {
  it('should accept normaliseByRMS as optional boolean', () => {
    const opts: PerformanceDeckRenderOptions = {
      normaliseByRMS: true,
    };
    expect(opts.normaliseByRMS).toBe(true);

    const optsOff: PerformanceDeckRenderOptions = {
      normaliseByRMS: false,
    };
    expect(optsOff.normaliseByRMS).toBe(false);
  });

  it('should accept normaliseToLevelDb as optional number', () => {
    const opts: PerformanceDeckRenderOptions = {
      normaliseToLevelDb: -14.0,
    };
    expect(opts.normaliseToLevelDb).toBe(-14.0);
  });

  it('should allow omitting normalization fields (C++ defaults apply)', () => {
    // When fields are omitted, the C++ engine uses defaults:
    // normaliseByRMS = true, normaliseToLevelDb = -14.0
    const opts: PerformanceDeckRenderOptions = {
      sampleRate: 44100,
      bitDepth: 24,
      usePlugins: true,
    };

    expect(opts.normaliseByRMS).toBeUndefined();
    expect(opts.normaliseToLevelDb).toBeUndefined();
    // Other fields should be set
    expect(opts.sampleRate).toBe(44100);
    expect(opts.bitDepth).toBe(24);
    expect(opts.usePlugins).toBe(true);
  });

  it('should allow combining normalization with all other render options', () => {
    const opts: PerformanceDeckRenderOptions = {
      sampleRate: 48000,
      bitDepth: 16,
      blockSize: 1024,
      usePlugins: true,
      useMasterPlugins: false,
      loopBars: 8,
      bpm: 140,
      restorePluginState: true,
      normaliseByRMS: true,
      normaliseToLevelDb: -14.0,
    };

    expect(opts.sampleRate).toBe(48000);
    expect(opts.bitDepth).toBe(16);
    expect(opts.blockSize).toBe(1024);
    expect(opts.usePlugins).toBe(true);
    expect(opts.useMasterPlugins).toBe(false);
    expect(opts.loopBars).toBe(8);
    expect(opts.bpm).toBe(140);
    expect(opts.restorePluginState).toBe(true);
    expect(opts.normaliseByRMS).toBe(true);
    expect(opts.normaliseToLevelDb).toBe(-14.0);
  });

  it('should allow custom normalization target level', () => {
    // User might want a different target level than the default -14.0 dBFS
    const opts: PerformanceDeckRenderOptions = {
      normaliseByRMS: true,
      normaliseToLevelDb: -18.0, // More conservative (broadcast standard)
    };
    expect(opts.normaliseToLevelDb).toBe(-18.0);

    const optsLouder: PerformanceDeckRenderOptions = {
      normaliseByRMS: true,
      normaliseToLevelDb: -10.0, // Louder target
    };
    expect(optsLouder.normaliseToLevelDb).toBe(-10.0);
  });

  it('should allow disabling normalization explicitly', () => {
    // User can explicitly disable normalization by setting normaliseByRMS: false
    const opts: PerformanceDeckRenderOptions = {
      normaliseByRMS: false,
      normaliseToLevelDb: -14.0, // Ignored when normaliseByRMS is false
    };
    expect(opts.normaliseByRMS).toBe(false);
  });

  it('should serialize to JSON correctly for C++ engine communication', () => {
    const opts: PerformanceDeckRenderOptions = {
      sampleRate: 44100,
      bpm: 120,
      loopBars: 4,
      normaliseByRMS: true,
      normaliseToLevelDb: -14.0,
    };

    // Simulate the JSON serialization that happens when passing to callMethod
    const json = JSON.stringify(opts);
    const parsed = JSON.parse(json) as PerformanceDeckRenderOptions;

    expect(parsed.normaliseByRMS).toBe(true);
    expect(parsed.normaliseToLevelDb).toBe(-14.0);
    expect(parsed.sampleRate).toBe(44100);
    expect(parsed.bpm).toBe(120);
    expect(parsed.loopBars).toBe(4);
  });

  it('should not include undefined fields in JSON serialization', () => {
    // When fields are omitted, they shouldn't appear in the JSON
    // This is important because the C++ fromJson() uses .value() with defaults
    const opts: PerformanceDeckRenderOptions = {
      sampleRate: 44100,
      bpm: 120,
    };

    const json = JSON.stringify(opts);
    const parsed = JSON.parse(json) as Record<string, unknown>;

    // These should be present
    expect(parsed.sampleRate).toBe(44100);
    expect(parsed.bpm).toBe(120);

    // These should NOT be present (undefined fields are omitted by JSON.stringify)
    expect('normaliseByRMS' in parsed).toBe(false);
    expect('normaliseToLevelDb' in parsed).toBe(false);
  });

  it('should handle negative dB values correctly in serialization', () => {
    // dBFS values are negative, ensure no sign issues in serialization
    const opts: PerformanceDeckRenderOptions = {
      normaliseToLevelDb: -14.0,
    };

    const json = JSON.stringify(opts);
    const parsed = JSON.parse(json) as PerformanceDeckRenderOptions;

    expect(parsed.normaliseToLevelDb).toBe(-14.0);
    expect(parsed.normaliseToLevelDb).toBeLessThan(0);
  });

  it('empty options object should be valid (all fields optional)', () => {
    const opts: PerformanceDeckRenderOptions = {};

    expect(Object.keys(opts)).toHaveLength(0);
    expect(opts.normaliseByRMS).toBeUndefined();
    expect(opts.normaliseToLevelDb).toBeUndefined();
    expect(opts.sampleRate).toBeUndefined();
  });
});
