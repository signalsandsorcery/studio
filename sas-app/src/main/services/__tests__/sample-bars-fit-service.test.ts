/**
 * The tempo-label helpers of `fitSampleToBars`. The fit's WAV surgery itself runs in the loop-fit integration suites,
 * on the core fit scope.
 */
import { describe, it, expect, jest } from '@jest/globals';

// Keep the module's electron/installer import chains out.
jest.mock('../time-stretch-service', () => ({ timeStretchAndIngest: jest.fn() }));
jest.mock('../sample-ingestion-service', () => ({ getSamplesCategoryDirectory: jest.fn(), computeMD5: jest.fn() }));

import { deriveAuthoritativeBpm, parseFolderBpm } from '../sample-bars-fit-service';


describe('deriveAuthoritativeBpm / parseFolderBpm', () => {
  it('parses an integer library folder name as the BPM label', () => {
    expect(parseFolderBpm('/Volumes/SAS Sample Library/124/loop.wav')).toBe(124);
    expect(parseFolderBpm('/Volumes/SAS Sample Library/90/x.wav')).toBe(90);
    expect(parseFolderBpm('/Volumes/SAS Sample Library/170/x.wav')).toBe(170);
  });

  it('ignores a parent dir that is not a plausible BPM integer', () => {
    expect(parseFolderBpm('/Users/me/2024/take.wav')).toBeNull(); // out of range (year)
    expect(parseFolderBpm('/Users/me/drums/kick.wav')).toBeNull(); // non-numeric
    expect(parseFolderBpm('/Users/me/808/kick.wav')).toBeNull(); // out of range
    expect(parseFolderBpm(null)).toBeNull();
    expect(parseFolderBpm(undefined)).toBeNull();
  });

  it('prefers the folder label over a wrong (half-time) stored bpm column', () => {
    // The MIR `bpm` column is a half-time error; the folder is ground truth.
    expect(deriveAuthoritativeBpm({ originalPath: '/lib/140/x.wav', bpm: 70 })).toBe(140);
  });

  it('falls back to the stored bpm when there is no folder label', () => {
    expect(
      deriveAuthoritativeBpm({ originalPath: '/Users/me/imports/x.wav', bpm: 128 }),
    ).toBe(128);
  });

  it('returns null when neither a folder label nor a stored bpm is available', () => {
    expect(
      deriveAuthoritativeBpm({ originalPath: '/Users/me/imports/x.wav', bpm: null }),
    ).toBeNull();
  });
});

