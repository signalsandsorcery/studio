/**
 * A generated transition between two sections of a finished song. The service hears the end of the first section, whole bars
 * of silence, and the start of the next, and fills the silence. What it made is as long as those bars and stands between the two:
 * the song gets longer by it, and both sections stay as they are.
 */
import { kWeightedPower } from '../audio/loudness';
import { buildWav, parseWavHeader } from '../audio/loop-wav';
import { blendTransitionEntryPcm16, softLimitStereo, type StereoFloat } from '../audio/transition-entry-blend';

const RATE = 48_000;
type Stereo = readonly [Int16Array, Int16Array];

export const SILENCE_SCENE_ID = 'SILENCE';
export const TRANSITION_TYPES = ['inpaint', 'drum-fill', 'riser', 'filter-sweep', 'breakdown'] as const;
export type TransitionType = (typeof TRANSITION_TYPES)[number];

/** How a generated sound was made: it goes with the published song. */
export interface BridgeProvenance {
  model: string;
  prompt: string;
  /** UTC, in whole seconds. */
  generatedAt: string;
  sourceOptionSha256: string;
  approvedBridgeSha256: string;
  approveGainDb?: number;
}
export interface SongBridge { channels: Stereo; provenance: BridgeProvenance }

/** Ensure published v3 provenance only includes approveGainDb when it is negative attenuation in [-24, 0) to 2 decimals. */
export function sanitizeBridgeProvenance(provenance: BridgeProvenance): BridgeProvenance {
  if (!Object.hasOwn(provenance, 'approveGainDb') || provenance.approveGainDb === undefined) return provenance;
  const raw = provenance.approveGainDb;
  const rounded = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw * 100) / 100 : NaN;
  if (Number.isFinite(rounded) && rounded >= -24 && rounded < 0) {
    return rounded === raw ? provenance : { ...provenance, approveGainDb: rounded };
  }
  const { approveGainDb: _dropped, ...clean } = provenance;
  return clean;
}

/** The service's limits, and the player's for one join (large-archive-v1 takes up to 960,000 frames / 20 s). */
const MOST_SIDE_BARS = 4;
const MOST_CONTEXT = 50 * RATE;
const MOST_BRIDGE = 950_000;
export const BRIDGE_BARS = [1, 2, 4];

export const sha256Hex = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/** Over 2 ms the transition begins and ends, and the next section begins at once. */
const EDGE = 96;
const HEAD_IN = 48;
const clip = (value: number): number => Math.max(-32768, Math.min(32767, Math.round(value)));

/** The transition with its edges, then `head`. */
export function withEdges(bridge: Stereo, head: Stereo): [Int16Array, Int16Array] {
  const length = bridge[0].length;
  return [0, 1].map((c) => {
    const out = new Int16Array(length + head[c].length);
    out.set(bridge[c]);
    out.set(head[c], length);
    for (let i = 0; i < EDGE; i += 1) {
      const gain = Math.sin((Math.PI / 2) * ((i + 0.5) / EDGE));
      out[i] = clip(out[i] * gain);
      out[length - 1 - i] = clip(out[length - 1 - i] * gain);
    }
    for (let i = 0; i < Math.min(HEAD_IN, head[c].length); i += 1) out[length + i] = clip((head[c][i] * (i + 1)) / HEAD_IN);
    return out;
  }) as [Int16Array, Int16Array];
}

export function stereoWav([left, right]: Stereo): Uint8Array<ArrayBuffer> {
  const pcm = new DataView(new ArrayBuffer(left.length * 4));
  for (let i = 0; i < left.length; i += 1) {
    pcm.setInt16(4 * i, left[i], true);
    pcm.setInt16(4 * i + 2, right[i], true);
  }
  const format = { audioFormat: 1, channels: 2, sampleRate: RATE, byteRate: RATE * 4, blockAlign: 4, bitsPerSample: 16, fmtChunkSize: 16, dataStart: 44, dataSize: pcm.byteLength };
  return new Uint8Array(buildWav(format, new Uint8Array(pcm.buffer)));
}

/** The sound of such a file, whatever stands around it. */
export function readStereoWav(wav: Uint8Array): [Int16Array, Int16Array] {
  const { audioFormat, channels, sampleRate, bitsPerSample, dataSize, dataStart } = parseWavHeader(wav);
  if (audioFormat !== 1 || channels !== 2 || sampleRate !== RATE || bitsPerSample !== 16) throw Error('This is not a 16-bit stereo WAV file at 48 kHz.');
  const frames = Math.floor(Math.min(dataSize, wav.length - dataStart) / 4);
  const view = new DataView(wav.buffer, wav.byteOffset + dataStart, frames * 4);
  return [0, 2].map((offset) => Int16Array.from({ length: frames }, (_, i) => view.getInt16(4 * i + offset, true))) as [Int16Array, Int16Array];
}

/** Where one section goes over into another (or from/to silence), in frames of the song. */
export interface SongPlace {
  /** Where the first section starts and ends, and where the second one starts and ends. */
  start: number;
  at: number;
  next: number;
  end: number;
  /** One bar in frames: the same on both sides. */
  bar: number;
  /** Optional silence edge marker for intros (`from: 'silence'`) or outros (`to: 'silence'`). */
  edge?: { from: 'scene' | 'silence'; to: 'scene' | 'silence' };
}

/** The numbers of bars a transition can have here. */
export const bridgeBars = (bar: number): number[] => BRIDGE_BARS.filter((bars) => bars * bar <= MOST_BRIDGE && (bars + 2) * bar <= MOST_CONTEXT);

export interface BridgeContext {
  bars: { before: number; gap: number; after: number };
  /** Where the silence is, in frames of the context. */
  gap: [number, number];
  channels: Stereo;
}

/** What the service hears: up to four bars of each scene side (0 bars on a silent intro/outro side), and the silence. */
export function bridgeContext(song: Stereo, { start, at, next, end, bar, edge }: SongPlace, gapBars: number): BridgeContext {
  const edgeFrom = edge?.from ?? 'scene';
  const edgeTo = edge?.to ?? 'scene';
  if (edgeFrom === 'silence' && edgeTo === 'silence') throw Error('A transition needs a scene on at least one side.');
  const whole = (frames: number): number => Math.min(MOST_SIDE_BARS, Math.floor(frames / bar + 1e-3));
  let before = edgeFrom === 'silence' ? 0 : whole(at - start);
  let after = edgeTo === 'silence' ? 0 : whole(end - next);
  if ((edgeFrom === 'scene' && before < 1) || (edgeTo === 'scene' && after < 1)) {
    throw Error('A transition needs a whole bar on each side.');
  }
  const minBefore = edgeFrom === 'scene' ? 1 : 0;
  const minAfter = edgeTo === 'scene' ? 1 : 0;
  while ((before + gapBars + after) * bar > MOST_CONTEXT && before + after > minBefore + minAfter) {
    if (before > minBefore && (before >= after || after <= minAfter)) before -= 1;
    else if (after > minAfter) after -= 1;
    else break;
  }
  const line = (bars: number): number => Math.round(bars * bar);
  const gap: [number, number] = [line(before), line(before + gapBars)];
  const total = line(before + gapBars + after);
  const channels = song.map((side) => {
    const out = new Int16Array(total);
    if (before > 0) out.set(side.subarray(Math.max(0, at - gap[0]), at), Math.max(0, gap[0] - at));
    if (after > 0) out.set(side.subarray(next, next + total - gap[1]), gap[1]);
    return out;
  }) as [Int16Array, Int16Array];
  return { bars: { before, gap: gapBars, after }, gap, channels };
}

/** Is there nothing to hear on this side of the gap? */
export function isSilent({ gap, channels }: BridgeContext, side: 'before' | 'after'): boolean {
  const [from, to] = side === 'before' ? [0, gap[0]] : [gap[1], channels[0].length];
  return channels.every((channel) => channel.subarray(from, to).every((value) => Math.abs(value) < 16));
}

/** "A:min7" as the service reads it: "Am7". What it would not know is the plain triad, and no chord is null. */
export function chordForService(chord: string): string | null {
  const normalized = chord
    .trim()
    .replace(/^([A-G]):?(?:flat|♭)/i, '$1b')
    .replace(/^([A-G]):?(?:sharp|♯)/i, '$1#');
  const [, root, quality] = /^([A-G][#b]?):?([^/]*)/.exec(normalized) ?? [];
  if (!root) return null;
  const short = quality.replace(/^maj(?!\d)/, '').replace(/^min/, 'm');
  return /^[A-Za-z0-9#b+]{0,8}$/.test(short) ? root + short : root;
}

export interface BridgeWish {
  type: TransitionType;
  bpm: number;
  meter: string;
  keys: { from: string | null; to: string | null };
  /** One for each bar of the transition, or empty when beforeChords/afterChords let Lyria 4 choose the bridge harmony. */
  chords?: string[];
  /** One for each kept bar of the first section right before the gap. */
  beforeChords?: string[];
  /** One for each kept bar of the second section right after the gap. */
  afterChords?: string[];
  /** Scene-to-scene (default), intro (`from: 'silence'`), or outro (`to: 'silence'`). */
  edge?: { from: 'scene' | 'silence'; to: 'scene' | 'silence' };
}

/** The request's body: the context as a WAV file, and what is wished for. */
export async function bridgeRequest(context: BridgeContext, wish: BridgeWish): Promise<{ contentType: string; body: Uint8Array<ArrayBuffer>; contextSha256: string }> {
  const wav = stereoWav(context.channels);
  const contextSha256 = await sha256Hex(wav);
  const boundary = `sas-${contextSha256.slice(0, 40)}`;
  const edge = wish.edge ?? { from: 'scene', to: 'scene' };
  const request = {
    type: wish.type,
    bpm: wish.bpm,
    meter: wish.meter,
    key: {
      from: edge.from === 'silence' ? null : wish.keys.from,
      to: edge.to === 'silence' ? null : wish.keys.to,
    },
    chords: wish.chords ?? [],
    ...(edge.from === 'scene' && wish.beforeChords?.length ? { beforeChords: wish.beforeChords } : {}),
    ...(edge.to === 'scene' && wish.afterChords?.length ? { afterChords: wish.afterChords } : {}),
    bars: context.bars,
    gapFrames: context.gap,
    contextSha256,
    edge,
  };
  const text = new TextEncoder();
  const parts = [
    text.encode(`--${boundary}\r\nContent-Disposition: form-data; name="context"; filename="context.wav"\r\nContent-Type: audio/wav\r\n\r\n`), wav,
    text.encode(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="request"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(request)}\r\n--${boundary}--\r\n`),
  ];
  const body = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    body.set(part, at);
    at += part.length;
  }
  return { contentType: `multipart/form-data; boundary=${boundary}`, body, contextSha256 };
}

const WINDOW = 3 * RATE;
/** The loudness of a stretch as one number, in LUFS. */
function loudness(channels: Stereo, from: number, to: number): number | null {
  const power = kWeightedPower(channels.map((side) => Float64Array.from(side.subarray(from, to), (value) => value / 32768)), RATE);
  const mean = power.reduce((sum, value) => sum + value, 0) / power.length;
  const level = -0.691 + 10 * Math.log10(mean);
  return level > -70 ? level : null;
}

/**
 * Match a transition bridge's loudness to its neighbouring scenes:
 * - Bridges louder than both neighbours (> +1 LU) are attenuated down to the neighbour mean (down to -24 dB).
 * - Per the .sasplay v3 provenance specification (`-24 <= approveGainDb < 0`), positive makeup gain is
 *   disabled by default so Lab never writes a positive `approveGainDb`. Quiet bridges (< -6 LU vs neighbours) are
 *   left unboosted and flagged `quiet: true`.
 */
function levelled(
  context: BridgeContext,
  bridge: Stereo,
  kind?: string,
  allowPositiveMakeupGain = false,
): { channels: Stereo; gainDb: number; quiet: boolean } {
  const frames = bridge[0].length;
  const total = context.channels[0].length;
  const hasBefore = context.gap[0] > 0;
  const hasAfter = total - context.gap[1] > 0;
  if (!hasBefore && !hasAfter) return { channels: bridge, gainDb: 0, quiet: false };

  let a: number;
  let b: number;
  let before = 0;
  let after = 0;
  let first = 0;
  let last = 0;
  if (hasBefore && hasAfter) {
    const size = Math.min(WINDOW, frames, context.gap[0], total - context.gap[1]);
    const levels = [
      loudness(bridge, 0, size), loudness(context.channels, context.gap[0] - size, context.gap[0]),
      loudness(bridge, frames - size, frames), loudness(context.channels, context.gap[1], context.gap[1] + size),
    ];
    if (levels.some((level) => level === null)) return { channels: bridge, gainDb: 0, quiet: false };
    [first, before, last, after] = levels as number[];
    [a, b] = [first - before, last - after];
  } else if (hasAfter) {
    const size = Math.min(WINDOW, frames, total - context.gap[1]);
    const br = loudness(bridge, frames - size, frames);
    const af = loudness(context.channels, context.gap[1], context.gap[1] + size);
    if (br === null || af === null) return { channels: bridge, gainDb: 0, quiet: false };
    first = last = br;
    before = after = af;
    a = b = br - af;
  } else {
    const size = Math.min(WINDOW, frames, context.gap[0]);
    const br = loudness(bridge, 0, size);
    const bf = loudness(context.channels, context.gap[0] - size, context.gap[0]);
    if (br === null || bf === null) return { channels: bridge, gainDb: 0, quiet: false };
    first = last = br;
    before = after = bf;
    a = b = br - bf;
  }

  let gainDb = 0;
  if (Math.min(a, b) > 1) {
    gainDb = Math.max(-24, Math.round(-50 * (a + b)) / 100);
  } else if (allowPositiveMakeupGain && a < 0 && b < 0 && (a + b) / 2 < -6.4) {
    const half = Math.max(1, frames >> 1);
    const climax = loudness(bridge, frames - half, frames) ?? last;
    const bridgeRef = Math.max(climax, (first + last) / 2);
    const neighborMean = (before + after) / 2;
    const targetOffset = kind === 'breakdown' ? -3.5 : -0.5;
    gainDb = Math.min(14, Math.max(0, Math.round(100 * (neighborMean + targetOffset - bridgeRef)) / 100));
  }

  const avgDiff = (a + b) / 2;
  if (Math.abs(gainDb) < 0.05) {
    return { channels: bridge, gainDb: 0, quiet: avgDiff < -6 };
  }

  const gain = 10 ** (gainDb / 20);
  let scaled: Stereo;
  if (gainDb > 0) {
    const floatPair: StereoFloat = [
      Float32Array.from(bridge[0], (v) => (v / 32768) * gain),
      Float32Array.from(bridge[1], (v) => (v / 32768) * gain),
    ];
    softLimitStereo(floatPair, -1.0);
    scaled = [
      Int16Array.from(floatPair[0], (v) => clip(v * 32767)),
      Int16Array.from(floatPair[1], (v) => clip(v * 32767)),
    ];
  } else {
    scaled = bridge.map((side) => side.map((value) => clip(value * gain))) as [Int16Array, Int16Array];
  }

  const residualDiff = avgDiff + gainDb;
  return { channels: scaled, gainDb, quiet: residualDiff < -6 };
}

/** Hits are found in steps of 5 ms: where the sound's movement jumps to three times what it was. */
const HOP = 240;
const LEAST_MOVE = 0.005 * 32768;
/** The places in frames where something is hit. */
function hitsIn([left, right]: Stereo): number[] {
  const power: number[] = [];
  for (let from = 0; from + HOP < left.length; from += HOP) {
    let sum = 0;
    for (let i = from; i < from + HOP; i += 1) sum += ((left[i + 1] + right[i + 1] - left[i] - right[i]) / 2) ** 2;
    power.push(sum);
  }
  const hits: number[] = [];
  for (let at = 4; at < power.length; at += 1) {
    const recent = power.slice(Math.max(0, at - 8), at).sort((a, b) => a - b);
    if (power[at] > LEAST_MOVE ** 2 * HOP && power[at] > 3 * recent[recent.length >> 1] && at * HOP - (hits.at(-1) ?? -RATE) >= 20 * HOP) hits.push(at * HOP);
  }
  return hits;
}

/**
 * How far the hits at the bar lines are off, in ms: the farthest of those that are meant for one. A hit more than a fifth of a
 * beat away is another note of the rhythm. Null when fewer than two bar lines have a hit.
 */
export function offBeatMs(sound: Stereo, lines: readonly number[], beat: number): number | null {
  const hits = hitsIn(sound);
  const off = lines.flatMap((line) => {
    const near = hits.map((hit) => hit - line).filter((away) => Math.abs(away) < beat / 5).sort((a, b) => Math.abs(a) - Math.abs(b));
    return near.slice(0, 1);
  });
  return off.length < 2 ? null : Math.round((Math.max(...off.map(Math.abs)) / RATE) * 1000);
}

const UNREADABLE = 'The transition that came back cannot be used. Make another one.';

/** Take the transition out of the service's answer, level-match it bidirectionally, and blend Scene A's groove/reverb hangover across the entry seam. */
export async function readBridge(
  answer: Record<string, unknown>,
  context: BridgeContext,
  beat: number,
  now: Date,
  kind?: TransitionType,
): Promise<{ bridge: SongBridge; quiet: boolean; offMs: number | null }> {
  const { audio_content: audio, clip_frames: place, model, prompt_used: prompt, result_sha256: source, type: answerType } = answer;
  if (typeof audio !== 'string' || !Array.isArray(place) || !place.every(Number.isInteger) || typeof model !== 'string' || typeof prompt !== 'string' || !/^[0-9a-f]{64}$/.test(String(source))) throw Error(UNREADABLE);
  let all: [Int16Array, Int16Array];
  try {
    all = readStereoWav(Uint8Array.from(atob(audio), (letter) => letter.charCodeAt(0)));
  } catch {
    throw Error(UNREADABLE);
  }
  const from = context.gap[0] - Number(place[0]);
  const frames = context.gap[1] - context.gap[0];
  if (from < 0 || from + frames > all[0].length) throw Error(UNREADABLE);
  const cut = all.map((side) => side.slice(from, from + frames)) as [Int16Array, Int16Array];
  const lines = Array.from({ length: context.bars.gap + 1 }, (_, bar) => from + Math.round((bar * frames) / context.bars.gap));
  const resolvedKind = kind ?? (typeof answerType === 'string' ? (answerType as TransitionType) : undefined);
  const { channels: levelledChannels, gainDb, quiet } = levelled(context, cut, resolvedKind);
  const beforeTail: Stereo = [
    context.channels[0].subarray(0, context.gap[0]),
    context.channels[1].subarray(0, context.gap[0]),
  ];
  const channels = blendTransitionEntryPcm16({
    beforeTail,
    bridge: levelledChannels,
    barFrames: frames / Math.max(context.bars.gap, 1),
    kind: resolvedKind,
    sampleRate: RATE,
  });
  // Ensure one-sided intros rise smoothly from digital silence and outros decay cleanly to digital silence.
  if (context.gap[0] === 0 && channels[0].length >= 720) {
    const fadeIn = Math.min(Math.round(0.015 * RATE), channels[0].length >> 2);
    for (let i = 0; i < fadeIn; i += 1) {
      const g = 0.5 * (1 - Math.cos((Math.PI * i) / fadeIn));
      channels[0][i] = clip(channels[0][i] * g);
      channels[1][i] = clip(channels[1][i] * g);
    }
  }
  if (context.gap[1] === context.channels[0].length && channels[0].length >= 2400) {
    const barFrames = frames / Math.max(context.bars.gap, 1);
    const fadeOut = Math.min(Math.max(Math.round(0.35 * barFrames), Math.round(0.05 * RATE)), channels[0].length >> 1);
    const startIdx = channels[0].length - fadeOut;
    for (let i = 0; i < fadeOut; i += 1) {
      const g = 0.5 * (1 + Math.cos((Math.PI * (i + 1)) / fadeOut));
      channels[0][startIdx + i] = clip(channels[0][startIdx + i] * g);
      channels[1][startIdx + i] = clip(channels[1][startIdx + i] * g);
    }
  }
  return {
    quiet,
    offMs: offBeatMs(all, lines, beat),
    bridge: {
      channels,
      provenance: {
        model: model.slice(0, 64) || 'unknown', prompt: prompt.slice(0, 4096) || 'unknown', generatedAt: `${now.toISOString().slice(0, 19)}Z`,
        sourceOptionSha256: String(source), approvedBridgeSha256: await sha256Hex(stereoWav(channels)),
        ...(gainDb < -0.05 ? { approveGainDb: gainDb } : {}),
      },
    },
  };
}

/** What the musician listens to: up to two bars before (0 on an intro), the transition, and two bars after (0 on an outro), as in the published song. */
export function bridgeAudition(context: BridgeContext, { channels }: SongBridge, bar: number): Uint8Array<ArrayBuffer> {
  const around = Math.round(2 * bar);
  const afterAvail = context.channels[0].length - context.gap[1];
  const head = afterAvail > 0
    ? (context.channels.map((side) => side.subarray(context.gap[1], context.gap[1] + around)) as [Int16Array, Int16Array])
    : ([new Int16Array(0), new Int16Array(0)] as [Int16Array, Int16Array]);
  const joined = withEdges(channels, head);
  return stereoWav(joined.map((side, c) => {
    const before = context.gap[0] > 0
      ? context.channels[c].subarray(Math.max(0, context.gap[0] - around), context.gap[0])
      : new Int16Array(0);
    const out = new Int16Array(before.length + side.length);
    out.set(before);
    out.set(side, before.length);
    return out;
  }) as [Int16Array, Int16Array]);
}
