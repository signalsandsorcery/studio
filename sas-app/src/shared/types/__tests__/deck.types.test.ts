/**
 * Tests for deck.types.ts utility functions
 */

import {
  uiDeckIdToEngineId,
  engineIdToUIDeckId,
  type DeckId,
  type UIDeckId,
  DECK_IDS,
} from '../deck.types';

describe('uiDeckIdToEngineId', () => {
  it('should map "left" to "loop-a"', () => {
    expect(uiDeckIdToEngineId('left')).toBe('loop-a');
  });

  it('should map "right" to "loop-b"', () => {
    expect(uiDeckIdToEngineId('right')).toBe('loop-b');
  });

  it('should handle all valid UI deck IDs', () => {
    const uiDeckIds: UIDeckId[] = ['left', 'right'];
    const expectedEngineIds: DeckId[] = ['loop-a', 'loop-b'];

    uiDeckIds.forEach((uiId, index) => {
      expect(uiDeckIdToEngineId(uiId)).toBe(expectedEngineIds[index]);
    });
  });
});

describe('engineIdToUIDeckId', () => {
  it('should map "loop-a" to "left"', () => {
    expect(engineIdToUIDeckId('loop-a')).toBe('left');
  });

  it('should map "loop-b" to "right"', () => {
    expect(engineIdToUIDeckId('loop-b')).toBe('right');
  });

  it('should handle all valid engine deck IDs', () => {
    const engineIds: DeckId[] = ['loop-a', 'loop-b'];
    const expectedUiIds: UIDeckId[] = ['left', 'right'];

    engineIds.forEach((engineId, index) => {
      expect(engineIdToUIDeckId(engineId)).toBe(expectedUiIds[index]);
    });
  });
});

describe('uiDeckIdToEngineId and engineIdToUIDeckId are inverses', () => {
  it('should be inverse functions for all UI deck IDs', () => {
    const uiDeckIds: UIDeckId[] = ['left', 'right'];

    for (const uiId of uiDeckIds) {
      const engineId = uiDeckIdToEngineId(uiId);
      expect(engineIdToUIDeckId(engineId)).toBe(uiId);
    }
  });

  it('should be inverse functions for all engine deck IDs', () => {
    const engineIds: DeckId[] = ['loop-a', 'loop-b'];

    for (const engineId of engineIds) {
      const uiId = engineIdToUIDeckId(engineId);
      expect(uiDeckIdToEngineId(uiId)).toBe(engineId);
    }
  });
});

describe('DECK_IDS constants', () => {
  it('should have correct values', () => {
    expect(DECK_IDS.LOOP_A).toBe('loop-a');
    expect(DECK_IDS.LOOP_B).toBe('loop-b');
  });

  it('should be compatible with mapping functions', () => {
    expect(engineIdToUIDeckId(DECK_IDS.LOOP_A)).toBe('left');
    expect(engineIdToUIDeckId(DECK_IDS.LOOP_B)).toBe('right');
  });
});
