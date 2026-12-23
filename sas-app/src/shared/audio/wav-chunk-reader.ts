/**
 * WAV chunk reader — a tiny, dependency-free RIFF walker that extracts the
 * three chunks carrying a sample's root note (used by pitched-sample import to
 * map a one-shot across the keyboard). NO `music-metadata` / native dependency.
 *
 * We read only the chunks we care about and tolerate junk: truncated files,
 * odd-length chunks (RIFF pads to even but some writers lie), unknown chunks,
 * and non-WAV inputs all resolve to "nothing found" rather than throwing.
 *
 *   smpl — dwMIDIUnityNote (the authoritative root note pro packs embed) + loops
 *   inst — UnshiftedNote (older root-note convention) + key range
 *   acid — ACIDized one-shot flag + rootNote (common in Loopmasters-style packs),
 *          and the loop's beat count, meter and tempo when the writer filled them in
 *   LIST/INFO/ISFT — the name of the software that wrote the file
 *
 * Pass (at least) the file head — 64 KB is plenty; these chunks sit
 * near the top, before the `data` chunk's audio.
 */

export interface WavSmplChunk {
  /** MIDI note the sample is recorded at (0-127). */
  midiUnityNote: number;
  /** Sample-frame loop points, if any (recorded for a future loop-aware sampler). */
  loops: Array<{ start: number; end: number }>;
}

export interface WavInstChunk {
  unshiftedNote: number;
  lowNote: number;
  highNote: number;
}

export interface WavAcidChunk {
  /** ACID "one shot" flag — when set, the file is a one-shot (root note may be nominal). */
  oneShot: boolean;
  /** Root MIDI note (0-127); only meaningful when not a pure one-shot. */
  rootNote: number;
  /** The loop's length and tempo as its writer stated them; absent when any of the fields is not a usable value. */
  timing?: WavAcidTiming;
}

export interface WavAcidTiming {
  /** Beats in the file, counted in the meter's own beat (the denominator). */
  beats: number;
  meterNumerator: number;
  meterDenominator: number;
  /** Beats per minute, as the 32-bit float the chunk holds. */
  tempo: number;
}

export interface WavChunks {
  sampleRate?: number;
  smpl?: WavSmplChunk;
  inst?: WavInstChunk;
  acid?: WavAcidChunk;
  /** LIST/INFO/ISFT: the software that wrote the file. */
  software?: string;
}

/** Read a 4-char ASCII tag, or '' if out of range. */
function tagAt(buf: Uint8Array, off: number): string {
  if (off + 4 > buf.length) return '';
  return latin1(buf, off, off + 4);
}

/** The bytes as text, one character a byte (a Node Buffer or a page's own bytes). */
function latin1(buf: Uint8Array, from: number, to: number): string {
  return String.fromCharCode(...buf.subarray(from, to));
}

/**
 * Walk a RIFF/WAVE buffer and pull out the smpl / inst / acid / fmt chunks.
 * Returns `{}` for anything that isn't a WAV or carries none of them.
 */
export function readWavChunks(buf: Uint8Array): WavChunks {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out: WavChunks = {};
  // RIFF header: "RIFF" <uint32 size> "WAVE"
  if (buf.length < 12 || tagAt(buf, 0) !== 'RIFF' || tagAt(buf, 8) !== 'WAVE') {
    return out;
  }

  let offset = 12;
  // Each chunk: <id:4><uint32 size><data:size>, data padded to even length.
  while (offset + 8 <= buf.length) {
    const id = tagAt(buf, offset);
    const size = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    // Guard against a lying/truncated size — clamp to what we actually have.
    const avail = Math.max(0, Math.min(size, buf.length - dataStart));

    if (id === 'fmt ' && avail >= 4) {
      // fmt: wFormatTag(2) nChannels(2) nSamplesPerSec(4) ...
      if (avail >= 8) out.sampleRate = view.getUint32(dataStart + 4, true);
    } else if (id === 'smpl' && avail >= 36) {
      const midiUnityNote = view.getUint32(dataStart + 12, true);
      const numLoops = view.getUint32(dataStart + 28, true);
      const loops: Array<{ start: number; end: number }> = [];
      // Each loop record is 24 bytes; start at dataStart + 36.
      for (let i = 0; i < numLoops; i += 1) {
        const lo = dataStart + 36 + i * 24;
        if (lo + 16 > dataStart + avail) break;
        loops.push({ start: view.getUint32(lo + 8, true), end: view.getUint32(lo + 12, true) });
      }
      if (midiUnityNote <= 127) out.smpl = { midiUnityNote, loops };
    } else if (id === 'inst' && avail >= 7) {
      const unshiftedNote = view.getUint8(dataStart + 0);
      const lowNote = view.getUint8(dataStart + 3);
      const highNote = view.getUint8(dataStart + 4);
      if (unshiftedNote <= 127) out.inst = { unshiftedNote, lowNote, highNote };
    } else if (id === 'acid' && avail >= 6) {
      const flags = view.getUint32(dataStart + 0, true);
      const rootNote = view.getUint16(dataStart + 4, true);
      out.acid = { oneShot: (flags & 0x01) !== 0, rootNote: rootNote <= 127 ? rootNote : 0 };
      // The full chunk is 24 bytes: ... beats(4) @12, meter denominator(2) @16, numerator(2) @18, tempo f32 @20.
      if (avail >= 24) {
        const timing: WavAcidTiming = {
          beats: view.getUint32(dataStart + 12, true),
          meterDenominator: view.getUint16(dataStart + 16, true),
          meterNumerator: view.getUint16(dataStart + 18, true),
          tempo: view.getFloat32(dataStart + 20, true),
        };
        const wholeNoteParts = [1, 2, 4, 8, 16, 32, 64];
        if (timing.beats > 0 && timing.meterNumerator > 0 && wholeNoteParts.includes(timing.meterDenominator)
          && Number.isFinite(timing.tempo) && timing.tempo > 0) {
          out.acid.timing = timing;
        }
      }
    } else if (id === 'LIST' && avail >= 4 && tagAt(buf, dataStart) === 'INFO') {
      // INFO is a list of sub-chunks with the same <id><size><data> shape; ISFT is a NUL-terminated string.
      const end = dataStart + avail;
      let sub = dataStart + 4;
      while (sub + 8 <= end) {
        const subSize = view.getUint32(sub + 4, true);
        const subEnd = Math.min(sub + 8 + subSize, end);
        if (tagAt(buf, sub) === 'ISFT') {
          const text = latin1(buf, sub + 8, Math.min(subEnd, sub + 8 + 1024));
          const nul = text.indexOf('\0');
          out.software = (nul >= 0 ? text.slice(0, nul) : text).trim();
        }
        sub += 8 + subSize + (subSize % 2);
      }
    }

    // Advance past data, honoring RIFF even-padding. If `size` was bogus (beyond
    // the buffer), bail — we can't trust further offsets.
    if (size > buf.length - dataStart && id !== '') {
      // Still record what we found; just stop walking.
      break;
    }
    const padded = size + (size % 2);
    offset = dataStart + padded;
    if (padded === 0 && id === '') break; // junk guard
  }

  return out;
}
