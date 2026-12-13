/**
 * Waveforms from the decoded stems (S-198): the lanes and the wave editor
 * draw each track's own stem — one loop pass, channels merged — at four
 * resolutions (the editor's StemPeaks). Pure, tested.
 */
import type { StemPeaks } from '@signalsandsorcery/arranger-ui';

import type { PcmBuffer } from './stemCache';

export const PEAK_LEVELS = [64, 256, 1024, 4096];

export function peaksOf(buffer: PcmBuffer): StemPeaks {
  const n = buffer.length;
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, ch) => buffer.getChannelData(ch));
  const levels = PEAK_LEVELS.map((samplesPerPeak) => {
    const buckets = Math.max(1, Math.ceil(n / samplesPerPeak));
    const min = new Float32Array(buckets);
    const max = new Float32Array(buckets);
    for (let b = 0; b < buckets; b++) {
      let lo = 0;
      let hi = 0;
      const end = Math.min(n, (b + 1) * samplesPerPeak);
      for (let i = b * samplesPerPeak; i < end; i++) {
        let v = 0;
        for (const ch of channels) v += ch[i];
        v /= channels.length || 1;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      min[b] = lo;
      max[b] = hi;
    }
    return { samplesPerPeak, min, max };
  });
  return { loopFrames: n, sampleRate: buffer.sampleRate, levels };
}
