// Parity tests verifying Web Studio (browserProjectPersistence.ts, browserContractPrompt.ts)
// and Electron share src/shared/utils/time-signature.ts as one source of truth.

import { describe, expect, it } from '@jest/globals';
import {
  DEFAULT_TIME_SIGNATURE,
  tryParseTimeSignature,
} from '../../../shared/utils/time-signature';
import {
  loadProjectState,
  saveProjectState,
  setSceneTimeSignature,
  type StorageLike,
} from '../browserProjectPersistence';
import {
  generateContractPromptViaGateway,
  parseContractPromptOffline,
} from '../browserContractPrompt';

function memoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

describe('Web <-> Electron time-signature parity', () => {
  it('accepts valid meters and rejects invalid denominators/numerators identically in setSceneTimeSignature', () => {
    const store = memoryStorage();
    // The project has the scene before it is edited: an edit never makes one.
    const updatedAt = new Date(0).toISOString();
    saveProjectState({ projectId: 'p-ts', activeSceneId: 's1', updatedAt, scenes: { s1: { id: 's1', updatedAt } } }, store);
    for (const valid of ['3/4', '4/4', '5/4', '6/8', '7/8', '12/8']) {
      expect(tryParseTimeSignature(valid)).not.toBeNull();
      const res = setSceneTimeSignature('p-ts', 's1', ` ${valid} `, store);
      expect(res.success).toBe(true);
      expect(loadProjectState('p-ts', store).scenes.s1.timeSignature).toBe(valid);
    }

    for (const invalid of ['0/4', '4/3', '99/7', '17/4', '4/5', 'bad']) {
      expect(tryParseTimeSignature(invalid)).toBeNull();
      expect(setSceneTimeSignature('p-ts', 's1', invalid, store).success).toBe(false);
    }
    // Last valid meter preserved
    expect(loadProjectState('p-ts', store).scenes.s1.timeSignature).toBe('12/8');
  });

  it('rejects invalid prompt/caller meters cleanly in parseContractPromptOffline & gateway', async () => {
    const badPrompt = parseContractPromptOffline('groove in 4/3 time');
    expect(badPrompt.effectiveTimeSignature).toBe(DEFAULT_TIME_SIGNATURE);
    expect(badPrompt.chords).toHaveLength(16);

    const badCaller = await generateContractPromptViaGateway(
      { prompt: 'funk groove', bars: 4, timeSignature: '99/7' },
      async () => ({
        success: true,
        data: {
          text: JSON.stringify({
            bpm: 110,
            key: { tonic: 'E', mode: 'minor' },
            style: 'funk',
            genre: 'funk',
            chords: ['Em', 'Am', 'Bm', 'Em'],
          }),
        },
      }),
    );
    expect(badCaller.success).toBe(true);
    expect(badCaller.effectiveTimeSignature).toBe(DEFAULT_TIME_SIGNATURE);
    expect(badCaller.chords).toHaveLength(16);
  });
});
