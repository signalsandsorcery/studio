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
 *   acid — ACIDized one-shot flag + rootNote (common in Loopmasters-style packs)
 *
 * Pass a Buffer of (at least) the file head — 64 KB is plenty; these chunks sit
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
}

export interface WavChunks {
  sampleRate?: number;
  smpl?: WavSmplChunk;
  inst?: WavInstChunk;
  acid?: WavAcidChunk;
}

/** Read a 4-char ASCII tag, or '' if out of range. */
function tagAt(buf: Buffer, off: number): string {
  if (off + 4 > buf.length) return '';
  return buf.toString('latin1', off, off + 4);
}

/**
 * Walk a RIFF/WAVE buffer and pull out the smpl / inst / acid / fmt chunks.
 * Returns `{}` for anything that isn't a WAV or carries none of them.
 */
export function readWavChunks(buf: Buffer): WavChunks {
  const out: WavChunks = {};
  // RIFF header: "RIFF" <uint32 size> "WAVE"
  if (buf.length < 12 || tagAt(buf, 0) !== 'RIFF' || tagAt(buf, 8) !== 'WAVE') {
    return out;
  }

  let offset = 12;
  // Each chunk: <id:4><uint32 size><data:size>, data padded to even length.
  while (offset + 8 <= buf.length) {
    const id = tagAt(buf, offset);
    const size = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    // Guard against a lying/truncated size — clamp to what we actually have.
    const avail = Math.max(0, Math.min(size, buf.length - dataStart));

    if (id === 'fmt ' && avail >= 4) {
      // fmt: wFormatTag(2) nChannels(2) nSamplesPerSec(4) ...
      if (avail >= 8) out.sampleRate = buf.readUInt32LE(dataStart + 4);
    } else if (id === 'smpl' && avail >= 36) {
      const midiUnityNote = buf.readUInt32LE(dataStart + 12);
      const numLoops = buf.readUInt32LE(dataStart + 28);
      const loops: Array<{ start: number; end: number }> = [];
      // Each loop record is 24 bytes; start at dataStart + 36.
      for (let i = 0; i < numLoops; i += 1) {
        const lo = dataStart + 36 + i * 24;
        if (lo + 16 > dataStart + avail) break;
        loops.push({ start: buf.readUInt32LE(lo + 8), end: buf.readUInt32LE(lo + 12) });
      }
      if (midiUnityNote <= 127) out.smpl = { midiUnityNote, loops };
    } else if (id === 'inst' && avail >= 7) {
      const unshiftedNote = buf.readUInt8(dataStart + 0);
      const lowNote = buf.readUInt8(dataStart + 3);
      const highNote = buf.readUInt8(dataStart + 4);
      if (unshiftedNote <= 127) out.inst = { unshiftedNote, lowNote, highNote };
    } else if (id === 'acid' && avail >= 6) {
      const flags = buf.readUInt32LE(dataStart + 0);
      const rootNote = buf.readUInt16LE(dataStart + 4);
      out.acid = { oneShot: (flags & 0x01) !== 0, rootNote: rootNote <= 127 ? rootNote : 0 };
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
