/**
 * WAV surgery on bytes in memory, for both hosts: read a header, decode and encode PCM (8/16/24-bit) or 32-bit float,
 * cut a window, tile a loop, and measure where the sound starts and ends. No file access: the desktop's
 * `wav-loop-trim.ts` reads and writes the files, the web app keeps the bytes in the browser.
 */

/**
 * Tolerance (in seconds) for treating "slightly off" durations as exact —
 * a 4.001s clip targeting 4s is exact, not a chop. Shared with the fit pipeline.
 */
export const DURATION_EQUALITY_TOLERANCE_SEC = 0.005;

/**
 * RMS level (dBFS) below which a window counts as silence. -60 dBFS is clearly
 * inaudible but safely above the 16-bit dither floor (~-96 dBFS), so quiet tails
 * of real content (reverb / cymbal decay) are not mistaken for silence.
 */
const TRAILING_SILENCE_FLOOR_DBFS = -60;

/** RMS analysis window for trailing-silence detection. */
const TRAILING_SILENCE_WINDOW_MS = 20;

/**
 * Max distance (in bars) between the detected end of audible content and the
 * nearest whole bar for a snap to apply. 1/16 bar (a 16th note in 4/4) absorbs
 * generator-tail + time-stretch rounding, yet leaves a genuinely odd-length
 * loop (e.g. a real 2.3-bar phrase) untouched.
 */
const SNAP_TOLERANCE_BARS = 0.0625;

/** `fmt ` tag of WAVE_FORMAT_EXTENSIBLE (resolved to its SubFormat in parseWavHeader). */
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

export interface WavFmt {
  audioFormat: number;       // 1 = PCM, 3 = IEEE float
  channels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitsPerSample: number;
  /** Offset in the source buffer where audio samples begin. */
  dataStart: number;
  /** Size in bytes of the audio sample data. */
  dataSize: number;
  /** Length of the fmt chunk's payload (usually 16). */
  fmtChunkSize: number;
}

/** Result of the trailing-silence whole-bar snap decision. */
export interface SilenceSnapResult {
  /**
   * Absolute time (s) to truncate the file to, or null to leave it untouched.
   * When non-null this is a whole-bar boundary at or just past the last
   * non-silent sample.
   */
  trimToSec: number | null;
  /** Detected end of audible content (s). Diagnostic. */
  contentEndSec: number;
  /** Whole-bar count chosen, or null when no snap was applied. Diagnostic. */
  snappedBars: number | null;
}

const viewOf = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);
const ascii = (b: Uint8Array, from: number, to: number): string => String.fromCharCode(...b.subarray(from, to));
const audioOf = (b: Uint8Array, fmt: WavFmt): Uint8Array => b.subarray(fmt.dataStart, fmt.dataStart + fmt.dataSize);

function indexOfTag(b: Uint8Array, tag: string, from: number): number {
  const wanted = Array.from(tag, (letter) => letter.charCodeAt(0));
  for (let i = b.indexOf(wanted[0], from); i >= 0; i = b.indexOf(wanted[0], i + 1)) if (wanted.every((byte, k) => b[i + k] === byte)) return i;
  return -1;
}

export function parseWavHeader(buf: Uint8Array): WavFmt {
  if (ascii(buf, 0, 4) !== 'RIFF') {
    throw new Error('not a RIFF file');
  }
  if (ascii(buf, 8, 12) !== 'WAVE') {
    throw new Error('not a WAVE file');
  }
  const view = viewOf(buf);
  // Walk the RIFF chunks (a byte search for 'data' can hit text inside a
  // LIST/bext chunk); fall back to the byte search for writers that lie about
  // chunk sizes.
  let fmtIdx = -1;
  let dataIdx = -1;
  for (let off = 12; off + 8 <= buf.length; ) {
    const id = ascii(buf, off, off + 4);
    const size = view.getUint32(off + 4, true);
    if (id === 'fmt ' && fmtIdx < 0) fmtIdx = off;
    if (id === 'data') {
      dataIdx = off;
      break;
    }
    off += 8 + size + (size & 1);
  }
  if (fmtIdx < 0) fmtIdx = indexOfTag(buf, 'fmt ', 12);
  if (fmtIdx < 0) throw new Error('missing fmt chunk');
  if (dataIdx < 0) dataIdx = indexOfTag(buf, 'data', 12);
  if (dataIdx < 0) throw new Error('missing data chunk');

  const fmtChunkSize = view.getUint32(fmtIdx + 4, true);
  let audioFormat = view.getUint16(fmtIdx + 8, true);
  // WAVE_FORMAT_EXTENSIBLE (Ableton / Splice 24-bit stereo exports): the real
  // format is the first two bytes of the SubFormat GUID (fmt payload offset
  // 24): 1 = PCM, 3 = IEEE float. Re-emitted files (buildWavBuffer) carry that
  // plain tag with a 16-byte fmt — the raw 0xFFFE tag with a 16-byte fmt is a
  // header some readers read as ZERO frames (a fmt "length < 40" check).
  if (audioFormat === WAVE_FORMAT_EXTENSIBLE && fmtChunkSize >= 40) {
    audioFormat = view.getUint16(fmtIdx + 8 + 24, true);
  }
  return {
    audioFormat,
    channels: view.getUint16(fmtIdx + 10, true),
    sampleRate: view.getUint32(fmtIdx + 12, true),
    byteRate: view.getUint32(fmtIdx + 16, true),
    blockAlign: view.getUint16(fmtIdx + 20, true),
    bitsPerSample: view.getUint16(fmtIdx + 22, true),
    fmtChunkSize,
    dataStart: dataIdx + 8,
    dataSize: view.getUint32(dataIdx + 4, true),
  };
}

export function buildWav(fmt: WavFmt, audioBytes: Uint8Array): Uint8Array {
  // A 16-byte fmt can only describe plain PCM / IEEE float. Never emit any
  // other tag: readers treat it as unplayable (a silent clip), so fail loudly.
  if (fmt.audioFormat !== 1 && fmt.audioFormat !== 3) {
    throw new Error(`Unsupported WAV audioFormat ${fmt.audioFormat} for re-emit (only PCM=1 / float32=3)`);
  }
  // Standard 16-byte fmt chunk; we ignore extra bytes.
  const fmtPayloadSize = 16;
  const dataChunkSize = audioBytes.length;
  const riffSize = 4 + (8 + fmtPayloadSize) + (8 + dataChunkSize); // 4='WAVE'
  const out = new Uint8Array(8 + riffSize);
  const view = viewOf(out);
  const tag = (at: number, text: string): void => {
    for (let i = 0; i < 4; i++) out[at + i] = text.charCodeAt(i);
  };
  tag(0, 'RIFF');
  view.setUint32(4, riffSize, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, fmtPayloadSize, true);
  view.setUint16(20, fmt.audioFormat, true);
  view.setUint16(22, fmt.channels, true);
  view.setUint32(24, fmt.sampleRate, true);
  view.setUint32(28, fmt.byteRate, true);
  view.setUint16(32, fmt.blockAlign, true);
  view.setUint16(34, fmt.bitsPerSample, true);
  tag(36, 'data');
  view.setUint32(40, dataChunkSize, true);
  out.set(audioBytes, 44);
  return out;
}

/**
 * Extract the audio between [startSec, endSec) into new WAV bytes (a
 * standard 16-byte-fmt PCM/float WAV). Frame-aligned. Used for leading-silence
 * trims and whole-bar windowing of a stretched clip. `chopWavToDuration` is the
 * `startSec = 0` case.
 */
export function windowWav(
  buf: Uint8Array, fmt: WavFmt, startSec: number, endSec: number, options: ChopOptions = {},
): Uint8Array {
  const startFrame = Math.max(0, Math.round(startSec * fmt.sampleRate));
  const endFrame = Math.max(startFrame, Math.round(endSec * fmt.sampleRate));
  const startByte = Math.min(fmt.dataSize, startFrame * fmt.blockAlign);
  const endByte = Math.min(fmt.dataSize, endFrame * fmt.blockAlign);
  let audio: Uint8Array = buf.subarray(fmt.dataStart + startByte, fmt.dataStart + endByte);
  if (options.fadeOutSec != null && options.fadeOutSec > 0 && audio.length > 0) {
    // Raised-cosine fade ending exactly at the cut, so a trimmed loop does not
    // click at its wrap. Applied to real audio only (before any padding).
    const samples = decodeSamples(audio, fmt);
    const frames = Math.floor(samples.length / fmt.channels);
    const fadeFrames = Math.min(frames, Math.max(1, Math.round(options.fadeOutSec * fmt.sampleRate)));
    for (let i = 0; i < fadeFrames; i++) {
      const g = 0.5 * (1 + Math.cos((Math.PI * (i + 1)) / fadeFrames));
      const f = frames - fadeFrames + i;
      for (let c = 0; c < fmt.channels; c++) samples[f * fmt.channels + c] *= g;
    }
    audio = encodeSamples(samples, fmt);
  }
  if (options.padToEnd) {
    // Silence-pad up to the requested window so a clip SHORTER than the
    // window comes out exactly the window long (digital zero — for every
    // PCM/float encoding the zero sample is all-zero bytes).
    const wantBytes = (endFrame - startFrame) * fmt.blockAlign;
    if (audio.length < wantBytes) {
      const padded = new Uint8Array(wantBytes);
      padded.set(audio);
      audio = padded;
    }
  }
  return buildWav(fmt, audio);
}

/**
 * Copies of a clip back to back, cut at exactly `durationSec`: out[t] = src[t mod srcFrames]. The period stays the
 * clip's own length, so the downbeat of every copy lands on the bar grid with no accumulating drift.
 */
export function tileWav(buf: Uint8Array, fmt: WavFmt, durationSec: number): Uint8Array {
  const source = decodeSamples(audioOf(buf, fmt), fmt);
  const channels = fmt.channels;
  const srcFrames = Math.floor(source.length / channels);
  if (srcFrames <= 0) throw new Error('loop-stitch: source clip has no frames');
  const targetFrames = Math.round(durationSec * fmt.sampleRate);
  const out = new Float64Array(targetFrames * channels);
  for (let t = 0; t < targetFrames; t++) {
    const from = (t % srcFrames) * channels;
    for (let c = 0; c < channels; c++) out[t * channels + c] = source[from + c];
  }
  return buildWav(fmt, encodeSamples(out, fmt));
}

/** Options for `chopWavRange`. */
export interface ChopOptions {
  /**
   * When the file ends before `endSec`, append digital silence so the output
   * is exactly `endSec - startSec` long (a 3.25-bar loop windowed to 4 bars
   * gets 0.75 bar of silence). Default false: clamp at end-of-file.
   */
  padToEnd?: boolean;
  /**
   * Raised-cosine fade-out (seconds) ending at the cut — used when a loop is
   * TRIMMED/CHOPPED mid-audio so the wrap back to bar 1 does not click.
   */
  fadeOutSec?: number;
}

export function decodeSamples(audio: Uint8Array, fmt: WavFmt): Float64Array {
  const totalSamples = audio.length / (fmt.bitsPerSample / 8);
  const view = viewOf(audio);
  const out = new Float64Array(totalSamples);
  if (fmt.audioFormat === 3 && fmt.bitsPerSample === 32) {
    for (let i = 0; i < totalSamples; i++) out[i] = view.getFloat32(i * 4, true);
    return out;
  }
  if (fmt.audioFormat !== 1) {
    throw new Error(`Unsupported WAV audioFormat ${fmt.audioFormat} (only PCM=1 / float32=3 supported)`);
  }
  if (fmt.bitsPerSample === 16) {
    for (let i = 0; i < totalSamples; i++) out[i] = view.getInt16(i * 2, true) / 32768;
    return out;
  }
  if (fmt.bitsPerSample === 24) {
    for (let i = 0; i < totalSamples; i++) {
      const off = i * 3;
      let s = audio[off] | (audio[off + 1] << 8) | (audio[off + 2] << 16);
      if (s & 0x800000) s |= ~0xffffff; // sign-extend 24→32
      out[i] = s / 8388608;
    }
    return out;
  }
  if (fmt.bitsPerSample === 8) {
    for (let i = 0; i < totalSamples; i++) out[i] = (audio[i] - 128) / 128;
    return out;
  }
  throw new Error(`Unsupported bits-per-sample ${fmt.bitsPerSample}`);
}

/** The integer of a sample, on the scale `decodeSamples` reads by: what an edit did not touch comes back exactly. */
const toInteger = (sample: number, scale: number): number => Math.max(-scale, Math.min(scale - 1, Math.round(sample * scale)));

export function encodeSamples(samples: Float64Array, fmt: WavFmt): Uint8Array {
  const out = new Uint8Array(samples.length * (fmt.bitsPerSample / 8));
  const view = viewOf(out);
  if (fmt.audioFormat === 3 && fmt.bitsPerSample === 32) {
    for (let i = 0; i < samples.length; i++) view.setFloat32(i * 4, samples[i], true);
    return out;
  }
  if (fmt.bitsPerSample === 16) {
    for (let i = 0; i < samples.length; i++) {
      view.setInt16(i * 2, toInteger(samples[i], 32768), true);
    }
    return out;
  }
  if (fmt.bitsPerSample === 24) {
    for (let i = 0; i < samples.length; i++) {
      const s = toInteger(samples[i], 8388608);
      const off = i * 3;
      out[off] = s & 0xff;
      out[off + 1] = (s >> 8) & 0xff;
      out[off + 2] = (s >> 16) & 0xff;
    }
    return out;
  }
  if (fmt.bitsPerSample === 8) {
    for (let i = 0; i < samples.length; i++) {
      out[i] = toInteger(samples[i], 128) + 128;
    }
    return out;
  }
  throw new Error(`Unsupported bits-per-sample ${fmt.bitsPerSample}`);
}

/**
 * RMS drop (dB) below the median groove level under which a TRAILING window
 * counts as a decay / ring-out tail rather than groove. Catches the classic
 * "4 bars of drums + a half-bar cymbal/reverb decay" loop whose tail sits
 * ~25 dB down — well above the -60 dBFS silence floor, so it would otherwise
 * inflate the measured bar count (4.0 → 4.5) and break whole-bar tiling.
 */
const GROOVE_DROP_DB = 15;

/** Audible-content measurement: a silence-floor span PLUS a groove (decay-excluded) span. */
export interface ContentMeasurement {
  /** Total file duration (s). */
  fileDurationSec: number;
  /** First/last window above the -60 dBFS silence floor (contentStartSec = leading silence). */
  contentStartSec: number;
  contentEndSec: number;
  /** `contentEndSec - contentStartSec` — span with only true silence stripped. */
  contentSpanSec: number;
  /** First/last window within `GROOVE_DROP_DB` of the median groove level. */
  grooveStartSec: number;
  grooveEndSec: number;
  /** `grooveEndSec - grooveStartSec` — span with a quiet decay/ring-out tail ALSO excluded. */
  grooveSpanSec: number;
}

/**
 * Measure where audible content begins/ends (-60 dBFS floor) AND where the
 * strong "groove" begins/ends (windows within `GROOVE_DROP_DB` of the median
 * groove level). The groove span excludes a quiet trailing decay/ring-out tail
 * so a "4 bars + a half-bar cymbal decay" loop measures 4 whole bars, not 4.5 —
 * which is what lets it tile a fixed-bar scene on-grid. The plain content span
 * is the input to the content-length stretch's bar-count when there is no decay.
 *
 * Best-effort: returns `null` on a non-PCM / decode failure so the caller can
 * fall back to the legacy BPM-ratio path. A fully-silent file returns a
 * zero-span measurement (not null).
 */
export function measureContent(buf: Uint8Array): ContentMeasurement | null {
  let fmt: WavFmt;
  try {
    fmt = parseWavHeader(buf);
  } catch {
    return null;
  }

  const channels = Math.max(1, fmt.channels);
  const sampleRate = fmt.sampleRate;
  if (sampleRate <= 0) return null;

  let samples: Float64Array;
  try {
    samples = decodeSamples(audioOf(buf, fmt), fmt);
  } catch {
    return null;
  }

  const frameCount = Math.floor(samples.length / channels);
  if (frameCount === 0) return null;

  const fileDurationSec = frameCount / sampleRate;
  const winFrames = Math.max(1, Math.round((TRAILING_SILENCE_WINDOW_MS / 1000) * sampleRate));
  const wsec = winFrames / sampleRate;
  const absFloor = Math.pow(10, TRAILING_SILENCE_FLOOR_DBFS / 20);

  // One full pass of per-window mono RMS.
  const nWin = Math.ceil(frameCount / winFrames);
  const rms = new Float64Array(nWin);
  for (let w = 0; w < nWin; w++) {
    const start = w * winFrames;
    const end = Math.min(frameCount, start + winFrames);
    let sumSquares = 0;
    for (let f = start; f < end; f++) {
      let mono = 0;
      for (let c = 0; c < channels; c++) mono += samples[f * channels + c];
      mono /= channels;
      sumSquares += mono * mono;
    }
    rms[w] = Math.sqrt(sumSquares / Math.max(1, end - start));
  }

  const firstAbove = (floor: number): number => {
    for (let w = 0; w < nWin; w++) if (rms[w] > floor) return w;
    return -1;
  };
  const lastAbove = (floor: number): number => {
    for (let w = nWin - 1; w >= 0; w--) if (rms[w] > floor) return w;
    return -1;
  };

  const cs = firstAbove(absFloor);
  if (cs < 0) {
    return {
      fileDurationSec,
      contentStartSec: 0, contentEndSec: 0, contentSpanSec: 0,
      grooveStartSec: 0, grooveEndSec: 0, grooveSpanSec: 0,
    };
  }
  const ce = lastAbove(absFloor) + 1;

  // Groove level = median RMS of the audible windows; a trailing window more
  // than GROOVE_DROP_DB below it is a decay tail, not groove.
  const loud = Array.from(rms).filter((r) => r > absFloor).sort((a, b) => a - b);
  const median = loud.length ? loud[Math.floor(loud.length / 2)] : absFloor;
  const grooveFloor = Math.max(absFloor, median * Math.pow(10, -GROOVE_DROP_DB / 20));
  const gs = firstAbove(grooveFloor);
  const ge = lastAbove(grooveFloor) + 1;

  const clamp = (sec: number): number => Math.min(sec, fileDurationSec);
  const contentStartSec = cs * wsec;
  const contentEndSec = clamp(ce * wsec);
  const grooveStartSec = (gs < 0 ? cs : gs) * wsec;
  const grooveEndSec = clamp((ge < 0 ? ce : ge) * wsec);
  return {
    fileDurationSec,
    contentStartSec,
    contentEndSec,
    contentSpanSec: contentEndSec - contentStartSec,
    grooveStartSec,
    grooveEndSec,
    grooveSpanSec: grooveEndSec - grooveStartSec,
  };
}

/**
 * Decide whether a loop should be trimmed to a whole-bar boundary because it
 * carries trailing silence (the classic `endAllowance` tail).
 *
 * Conservative by design — returns `trimToSec: null` (leave the file alone)
 * unless ALL of these hold:
 *   1. There is meaningful trailing silence (audible content ends before the
 *      file does, by more than one analysis window).
 *   2. The end of audible content sits within `SNAP_TOLERANCE_BARS` of a whole
 *      bar (so a genuinely odd-length loop is not corrupted).
 *   3. Snapping to that whole bar actually removes silence.
 *
 * Pure detection + arithmetic (no writes); the caller does the trim.
 *
 * @param buf         The WAV's bytes.
 * @param durationSec Total duration of the file in seconds.
 * @param barSec      Length of one bar in seconds at the file's tempo
 *                    (`4 * 60 / bpm` for 4/4).
 */
export function silenceSnap(
  buf: Uint8Array,
  durationSec: number,
  barSec: number,
): SilenceSnapResult {
  const noSnap = (contentEndSec: number): SilenceSnapResult => ({
    trimToSec: null,
    contentEndSec,
    snappedBars: null,
  });

  if (!(barSec > 0) || !(durationSec > 0)) return noSnap(durationSec);

  let fmt: WavFmt;
  try {
    fmt = parseWavHeader(buf);
  } catch {
    return noSnap(durationSec);
  }

  const channels = Math.max(1, fmt.channels);
  const sampleRate = fmt.sampleRate;
  if (sampleRate <= 0) return noSnap(durationSec);

  let samples: Float64Array;
  try {
    samples = decodeSamples(audioOf(buf, fmt), fmt);
  } catch {
    return noSnap(durationSec);
  }

  const frameCount = Math.floor(samples.length / channels);
  if (frameCount === 0) return noSnap(durationSec);

  const winFrames = Math.max(1, Math.round((TRAILING_SILENCE_WINDOW_MS / 1000) * sampleRate));
  const floorLinear = Math.pow(10, TRAILING_SILENCE_FLOOR_DBFS / 20);

  // Walk backward in windows; the first window (from the end) whose mono RMS
  // exceeds the silence floor marks the end of audible content.
  let contentEndFrame = 0;
  for (let end = frameCount; end > 0; end -= winFrames) {
    const start = Math.max(0, end - winFrames);
    let sumSquares = 0;
    for (let f = start; f < end; f++) {
      let mono = 0;
      for (let c = 0; c < channels; c++) mono += samples[f * channels + c];
      mono /= channels;
      sumSquares += mono * mono;
    }
    const rms = Math.sqrt(sumSquares / (end - start));
    if (rms > floorLinear) {
      contentEndFrame = end;
      break;
    }
  }

  if (contentEndFrame === 0) return noSnap(0); // whole clip is silent — leave it.

  const contentEndSec = contentEndFrame / sampleRate;
  const oneWindowSec = winFrames / sampleRate;

  // No meaningful trailing silence → nothing to do.
  if (contentEndSec >= durationSec - oneWindowSec) return noSnap(contentEndSec);

  // Snap to the nearest whole bar, but only when the content end is genuinely
  // near a bar boundary (else it's an odd-length loop we must not corrupt).
  const barsAtContentEnd = contentEndSec / barSec;
  const nearestBars = Math.max(1, Math.round(barsAtContentEnd));
  if (Math.abs(barsAtContentEnd - nearestBars) > SNAP_TOLERANCE_BARS) {
    return noSnap(contentEndSec);
  }

  const snapSec = nearestBars * barSec;
  // The snap must actually remove silence (otherwise let the normal path run).
  if (snapSec >= durationSec - DURATION_EQUALITY_TOLERANCE_SEC) return noSnap(contentEndSec);

  return { trimToSec: snapSec, contentEndSec, snappedBars: nearestBars };
}
