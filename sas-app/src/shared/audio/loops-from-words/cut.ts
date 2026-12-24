/**
 * Loops from a recording that plays the same bars several times. Each pass is cut out, brought to the project's exact tempo and
 * length, closed so that its end leads into its beginning, and then measured again as it is. Only what matches is offered;
 * the others are kept beside it with what was wrong.
 */
import { decodeSamples, encodeSamples, buildWav, parseWavHeader, type WavFmt } from '../loop-wav';
import type { StretchWav } from '../loop-fit';
import type { Pace } from '../master';
import { resample } from '../resample';
import { compareHarmony, findBeat, findHits, findNotes, firstBar, firstSound, LIMITS, offBeat, type Beat, type Sound } from './measure';
import type { LoopPlan } from './wish';

export interface MadeLoop {
  /** Which pass of the recording it was, from 0. */
  pass: number;
  /** 24-bit, at the recording's rate, exactly as long as its bars. */
  wav: Uint8Array;
  /** What does not match. Empty: everything that could be measured does. */
  misses: string[];
  /** What nobody measured. */
  unknown: string[];
  /** The numbers behind it, for a report. */
  measured: { bpm: number | null; offBeatMs: number | null; chordFit: number | null; wrongBars: number[]; movedSemitones: number };
}

export interface LoopHarvest {
  /** The best first. */
  loops: MadeLoop[];
  missed: MadeLoop[];
}

export interface LoopTools { stretch: StretchWav; pace: Pace }

export const MOST_LOOPS = 4;
/** Around each cut, so that a stretch has settled and the seam has sound to use. */
const ROLL_SEC = 0.5;
const SEAM_SEC = 0.03;
/** A drift smaller than this over a whole loop needs no stretch. */
const LEAST_DRIFT = 0.002;
/** A pitch is moved by playing faster or slower: near fractions of 2^(1/12) and 2^(2/12), within 0.1 cent. */
const PITCH_STEPS: Record<number, readonly [number, number]> = { 1: [89, 84], 2: [55, 49] };

const UNREADABLE = 'The sound that came back cannot be read.';

export function readSound(wav: Uint8Array): Sound {
  let fmt: WavFmt;
  let samples: Float64Array;
  try {
    fmt = parseWavHeader(wav);
    const whole = Math.min(fmt.dataSize, wav.length - fmt.dataStart);
    samples = decodeSamples(wav.subarray(fmt.dataStart, fmt.dataStart + whole - (whole % fmt.blockAlign)), fmt);
  } catch {
    throw Error(UNREADABLE);
  }
  const { channels, sampleRate: rate } = fmt;
  const frames = Math.floor(samples.length / channels);
  if (!frames || !channels || !rate) throw Error(UNREADABLE);
  return { rate, channels: Array.from({ length: Math.min(2, channels) }, (_, c) => Float32Array.from({ length: frames }, (_unused, i) => samples[i * channels + c])) };
}

export function writeSound({ channels, rate }: Sound, bits: 24 | 32 = 24): Uint8Array {
  const [count, frames] = [channels.length, channels[0].length];
  const together = new Float64Array(frames * count);
  channels.forEach((x, c) => x.forEach((value, i) => { together[i * count + c] = value; }));
  const blockAlign = (count * bits) / 8;
  const fmt: WavFmt = {
    audioFormat: bits === 32 ? 3 : 1, channels: count, sampleRate: rate, byteRate: rate * blockAlign, blockAlign, bitsPerSample: bits,
    fmtChunkSize: 16, dataStart: 44, dataSize: frames * blockAlign,
  };
  return buildWav(fmt, encodeSamples(together, fmt));
}

const part = ({ channels, rate }: Sound, from: number, to: number): Sound => ({ rate, channels: channels.map((x) => x.slice(from, to)) });

/** The loop from `at`. Its last moment goes over into the sound that came before it, so that its beginning follows naturally. */
export function closeLoop({ channels, rate }: Sound, at: number, frames: number): Sound {
  const loop = channels.map((x) => {
    const out = new Float32Array(frames);
    out.set(x.subarray(at, at + frames));
    return out;
  });
  const seam = Math.min(Math.round(SEAM_SEC * rate), Math.floor(frames / 4));
  const before = at >= seam;
  // Without a sound before it, its beginning takes over from what came after it.
  if (!before && at + frames + seam > channels[0].length) return { channels: loop, rate };
  const [place, other] = before ? [frames - seam, at - seam] : [0, at + frames];
  let [both, one, two] = [0, 0, 0];
  loop.forEach((x, c) => {
    for (let i = 0; i < seam; i += 1) {
      const [a, b] = [x[place + i], channels[c][other + i]];
      both += a * b;
      one += a * a;
      two += b * b;
    }
  });
  const alike = one && two ? Math.max(0, both / Math.sqrt(one * two)) : 1;
  loop.forEach((x, c) => {
    for (let i = 0; i < seam; i += 1) {
      const enter = (i + 1) / seam;
      const gain = before ? enter : 1 - i / seam;
      // As loud in the middle as at its ends, whether the two are the same sound or not.
      const level = Math.sqrt(gain ** 2 + (1 - gain) ** 2 + 2 * gain * (1 - gain) * alike);
      x[place + i] = ((1 - gain) * x[place + i] + gain * channels[c][other + i]) / level;
    }
  });
  return { channels: loop, rate };
}

/** The sound `speed` times as fast and `semitones` higher. */
async function change(sound: Sound, speed: number, semitones: number, { stretch, pace }: LoopTools): Promise<Sound> {
  const [up, down] = PITCH_STEPS[Math.abs(semitones)] ?? [1, 1];
  const [from, to] = semitones < 0 ? [down, up] : [up, down];
  // Playing faster also raises the pitch; the stretch gives back the time that takes.
  const tempo = (speed * to) / from;
  const stretched = tempo === 1 ? sound : readSound(await stretch(writeSound(sound, 32), tempo));
  return semitones ? { rate: sound.rate, channels: await resample(stretched.channels, from, to, pace) } : stretched;
}

const list = (all: readonly number[]): string => (all.length < 2 ? all.join('') : `${all.slice(0, -1).join(', ')} and ${all.at(-1)}`);
const rounded = (value: number): number => Math.round(value * 10) / 10;

/** What the finished loop is like. The `beat` is the recording's: a short loop alone may have too few attacks to tell. */
async function judge(loop: Sound, plan: LoopPlan, beat: Beat | null, pace: Pace): Promise<Pick<MadeLoop, 'misses' | 'unknown'> & { off: number | null; fit: number | null; wrongBars: number[]; semitones: number }> {
  const quarter = 60 / plan.bpm;
  const misses: string[] = [];
  const unknown: string[] = [];
  let off: number | null = null;
  if (beat && Math.abs(beat.ratio - 1) > LIMITS.stretch) misses.push(`Its tempo is ${rounded(plan.askedBpm / beat.ratio)} BPM, not ${plan.bpm}.`);
  else {
    const found = beat && offBeat(await findHits(loop, pace), quarter, beat.parts);
    if (!found) unknown.push('It has no clear attacks, so its tempo and beat were not checked.');
    else if (!found.steady) misses.push('It does not keep a steady beat.');
    else {
      off = rounded(found.ms);
      if (Math.abs(found.ms) > LIMITS.offBeatMs) misses.push(`It lies ${Math.round(Math.abs(found.ms))} ms ${found.ms > 0 ? 'behind' : 'ahead of'} the beat.`);
    }
  }
  const harmony = compareHarmony(await findNotes(loop, pace), plan.harmony, 0, quarter, plan.quartersPerBar, plan.keyOnly);
  const what = plan.keyOnly ? 'key' : 'chords';
  if (!harmony || !harmony.heard) unknown.push(`It has no clear notes, so its ${what} ${plan.keyOnly ? 'was' : 'were'} not checked.`);
  else {
    if (harmony.semitones) misses.push(`It sounds ${Math.abs(harmony.semitones)} semitone${Math.abs(harmony.semitones) === 1 ? '' : 's'} too ${harmony.semitones > 0 ? 'high' : 'low'}.`);
    else if (harmony.wrongBars.length) misses.push(`Other chords in bar${harmony.wrongBars.length > 1 ? 's' : ''} ${list(harmony.wrongBars)}.`);
    if (harmony.heard < harmony.of) unknown.push(`Its ${what} could be checked in ${harmony.heard} of ${harmony.of} places.`);
  }
  if (plan.voice) unknown.push('A voice cannot be checked.');
  return { misses, unknown, off, fit: harmony?.heard ? harmony.fit : null, wrongBars: harmony?.wrongBars ?? [], semitones: harmony?.semitones ?? 0 };
}

/** Throws a sentence for the person when the recording holds no loop at all. */
export async function harvestLoops(wav: Uint8Array, plan: LoopPlan, tools: LoopTools): Promise<LoopHarvest> {
  const sound = readSound(wav);
  const { rate } = sound;
  const seconds = sound.channels[0].length / rate;
  const asked = 60 / plan.askedBpm;
  const [hits, notes] = [await findHits(sound, tools.pace), await findNotes(sound, tools.pace)];
  const beat = findBeat(hits, asked, seconds);
  // At another tempo the cuts follow the one that was asked for: such a loop is only there to be listened to.
  const quarter = asked * (beat && Math.abs(beat.ratio - 1) <= LIMITS.stretch ? beat.ratio : 1);
  const heardFrom = firstSound(sound);
  const line = beat ? beat.at + Math.round((heardFrom - beat.at) / quarter) * quarter : heardFrom;
  const start = line + quarter * firstBar(notes, plan.harmony, line, quarter, { quarters: plan.quartersPerBar, inLoop: plan.bars, slot: plan.slot }, seconds);
  const length = plan.bars * plan.quartersPerBar * quarter;
  const frames = Math.round((plan.bars * plan.quartersPerBar * 60 * rate) / plan.bpm);
  const exact = quarter / (60 / plan.bpm);
  const speed = Math.abs(length - length / exact) < LEAST_DRIFT ? 1 : exact;

  const made: MadeLoop[] = [];
  const passes = Math.floor((seconds - start + 0.005) / length);
  for (let pass = start < -0.005 ? 1 : 0; pass < passes; pass += 1) {
    const from = Math.max(0, start + pass * length);
    const low = Math.max(0, Math.round((from - ROLL_SEC) * rate));
    const raw = part(sound, low, Math.min(sound.channels[0].length, Math.round((from + length + ROLL_SEC) * rate)));
    const cut = async (semitones: number): Promise<Sound> =>
      closeLoop(await change(raw, speed, semitones, tools), Math.max(0, Math.round((from * rate - low) / speed)), frames);
    let loop = await cut(0);
    let found = await judge(loop, plan, beat, tools.pace);
    let moved = 0;
    if (found.semitones && PITCH_STEPS[Math.abs(found.semitones)]) {
      const other = await cut(-found.semitones);
      const again = await judge(other, plan, beat, tools.pace);
      if (again.misses.length < found.misses.length) {
        moved = -found.semitones;
        [loop, found] = [other, again];
      }
    }
    made.push({
      pass, wav: writeSound(loop), misses: found.misses, unknown: found.unknown,
      measured: { bpm: beat && rounded(plan.askedBpm / beat.ratio), offBeatMs: found.off, chordFit: found.fit, wrongBars: found.wrongBars, movedSemitones: moved },
    });
    await tools.pace((pass + 1) / passes);
  }
  if (!made.length) throw Error(`The sound that came back is shorter than ${plan.bars} bar${plan.bars === 1 ? '' : 's'}.`);
  // The first pass may begin softly and the last one end: with others to choose from, those come first.
  const edge = ({ pass }: MadeLoop): number => Number(pass === 0 || pass === passes - 1);
  made.sort((a, b) => a.misses.length - b.misses.length || edge(a) - edge(b) || (b.measured.chordFit ?? 0) - (a.measured.chordFit ?? 0) || a.pass - b.pass);
  return {
    loops: made.filter(({ misses }) => !misses.length).slice(0, MOST_LOOPS),
    missed: made.filter(({ misses }) => misses.length).slice(0, MOST_LOOPS),
  };
}
