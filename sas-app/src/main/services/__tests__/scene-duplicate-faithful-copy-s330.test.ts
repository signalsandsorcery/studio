/**
 * S-330: the row-copy key helpers a scene duplicate used (track-row-copy.ts). The legacy duplicate itself
 * (duplicateSceneWithEngine) read and wrote the retired music DB (D-672) and refuses; a core project duplicates through
 * the core.
 */
import { randomUUID } from 'crypto';
import { rekeyTrackKey, remapTrackIdsInValue } from '../track-row-copy';

describe('S-330 key / value helpers', () => {
  const a = randomUUID();
  const b = randomUUID();
  const map = new Map([[a, b]]);

  it('rekeyTrackKey re-keys only `track:<mapped id>:…`', () => {
    expect(rekeyTrackKey(`track:${a}:samplePath`, map)).toBe(`track:${b}:samplePath`);
    expect(rekeyTrackKey(`track:${a}:fx:0`, map)).toBe(`track:${b}:fx:0`);
    expect(rekeyTrackKey(`track:other:prompt`, map)).toBe('track:other:prompt');
    expect(rekeyTrackKey(`panel:${a}`, map)).toBe(`panel:${a}`);
  });

  it('remapTrackIdsInValue replaces UUID ids only (a short id is never a substring hit)', () => {
    expect(remapTrackIdsInValue(`{"partnerDbId":"${a}","x":"${a}"}`, map)).toBe(`{"partnerDbId":"${b}","x":"${b}"}`);
    expect(remapTrackIdsInValue('"track-10"', new Map([['track-1', 'zzz']]))).toBe('"track-10"');
  });
});
