/**
 * Tests for audio-routing.types.ts utility functions
 */

import {
  channelPairFromIndex,
  channelPairToIndex,
  formatChannelPair,
} from '../audio-routing.types';

describe('channelPairFromIndex', () => {
  it('should convert 0-based index to 1-based channel pair', () => {
    expect(channelPairFromIndex(0)).toEqual({ left: 1, right: 2 });
    expect(channelPairFromIndex(1)).toEqual({ left: 3, right: 4 });
    expect(channelPairFromIndex(2)).toEqual({ left: 5, right: 6 });
    expect(channelPairFromIndex(3)).toEqual({ left: 7, right: 8 });
  });

  it('should handle large indices', () => {
    expect(channelPairFromIndex(10)).toEqual({ left: 21, right: 22 });
  });

  it('should handle index 0 correctly', () => {
    const result = channelPairFromIndex(0);
    expect(result.left).toBe(1);
    expect(result.right).toBe(2);
  });
});

describe('channelPairToIndex', () => {
  it('should convert 1-based channel pair to 0-based index', () => {
    expect(channelPairToIndex({ left: 1, right: 2 })).toBe(0);
    expect(channelPairToIndex({ left: 3, right: 4 })).toBe(1);
    expect(channelPairToIndex({ left: 5, right: 6 })).toBe(2);
    expect(channelPairToIndex({ left: 7, right: 8 })).toBe(3);
  });

  it('should be inverse of channelPairFromIndex', () => {
    for (let i = 0; i < 10; i++) {
      const pair = channelPairFromIndex(i);
      expect(channelPairToIndex(pair)).toBe(i);
    }
  });

  it('should handle non-standard pairs (uses left channel only)', () => {
    // channelPairToIndex uses Math.floor((pair.left - 1) / 2)
    expect(channelPairToIndex({ left: 1, right: 99 })).toBe(0);
    expect(channelPairToIndex({ left: 3, right: 99 })).toBe(1);
  });
});

describe('formatChannelPair', () => {
  it('should format channel pair as "left-right" string', () => {
    expect(formatChannelPair({ left: 1, right: 2 })).toBe('1-2');
    expect(formatChannelPair({ left: 3, right: 4 })).toBe('3-4');
    expect(formatChannelPair({ left: 5, right: 6 })).toBe('5-6');
  });

  it('should handle any channel numbers', () => {
    expect(formatChannelPair({ left: 15, right: 16 })).toBe('15-16');
    expect(formatChannelPair({ left: 99, right: 100 })).toBe('99-100');
  });
});
