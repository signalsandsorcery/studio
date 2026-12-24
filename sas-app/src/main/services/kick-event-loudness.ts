/** How loud the kick in a WAV file is, in LUFS units. The file holds only the kick. */

import { hitLoudness, kWeightedPower } from '../../shared/audio/loudness';
import { WavReader } from './arranger/wav-stream';

/** Null when nothing is heard at any hit. */
export function kickEventLoudness(path: string, onsetsSec: readonly number[]): number | null {
  const reader = new WavReader(path);
  try {
    const { sampleRate, channels, frames } = reader.info;
    const interleaved = reader.read(0, frames);
    const split = Array.from({ length: channels }, (_, c) => Float64Array.from({ length: frames }, (__, i) => interleaved[i * channels + c]));
    return hitLoudness(kWeightedPower(split, sampleRate), sampleRate, onsetsSec);
  } finally {
    reader.close();
  }
}
