/**
 * Loops from a recording that plays the same bars several times. Each pass is cut out, brought to the project's exact tempo and
 * length, closed so that its end leads into its beginning, and then measured again as it is. Only what matches is offered;
 * the others are kept beside it with what was wrong. Too few whole passes that match: then one is put together from their
 * good bars.
 */
import { decodeSamples, encodeSamples, buildWav, parseWavHeader, type WavFmt } from '../loop-wav';
import type { StretchWav } from '../loop-fit';
import type { Pace } from '../master';
import { resample } from '../resample';
import { LIMITS } from './limits';
import { compareHarmony, findBeat, findHits, findNotes, firstBar, firstSound, offBeat, type Beat, type Sound } from './measure';
import type { LoopPlan } from './wish';

export interface MadeLoop {
  /** Which pass of the recording each bar is from, counted from 0. Mostly one and the same. */
  passes: number[];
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

/** Around each cut, so that a stretch has settled and the seam has sound to use. */
const ROLL_SEC = 0.5;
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

type Channels = readonly Float32Array[];

/** From `place` on, `into` goes over into `other` (or comes out of it). As loud in the middle as at both ends, alike or not. */
function goOver(into: Channels, place: number, other: Channels, from: number, frames: number, out = false): void {
  let [both, one, two] = [0, 0, 0];
  into.forEach((x, c) => {
    for (let i = 0; i < frames; i += 1) {
      const [a, b] = [x[place + i], other[c][from + i]];
      both += a * b;
      one += a * a;
      two += b * b;
    }
  });
  const alike = one && two ? Math.max(0, both / Math.sqrt(one * two)) : 1;
  into.forEach((x, c) => {
    for (let i = 0; i < frames; i += 1) {
      const gain = out ? 1 - i / frames : (i + 1) / frames;
      const level = Math.sqrt(gain ** 2 + (1 - gain) ** 2 + 2 * gain * (1 - gain) * alike);
      x[place + i] = ((1 - gain) * x[place + i] + gain * other[c][from + i]) / level;
    }
  });
}

/** Whether a loop cut from `at` can be closed: there is sound before it, or after it. */
const closes = ({ channels }: Sound, at: number, frames: number, seam: number): boolean => at >= seam || at + frames + seam <= channels[0].length;

/** Its last moment goes over into the sound that came before its beginning, so that the beginning follows naturally. */
function close(loop: Channels, { channels }: Sound, at: number, frames: number, seam: number): void {
  if (at >= seam) goOver(loop, frames - seam, channels, at - seam, seam);
  // Without a sound before it, its beginning comes out of what followed it.
  else if (closes({ channels, rate: 0 }, at, frames, seam)) goOver(loop, 0, channels, at + frames, seam, true);
}

/** The loop from `at`. */
export function closeLoop({ channels, rate }: Sound, at: number, frames: number): Sound {
  const loop = channels.map((x) => {
    const out = new Float32Array(frames);
    out.set(x.subarray(at, at + frames));
    return out;
  });
  close(loop, { channels, rate }, at, frames, Math.min(Math.round(LIMITS.seam * rate), Math.floor(frames / 4)));
  return { channels: loop, rate };
}

/** One pass at the project's tempo, with some sound around it: the loop begins at `at`. */
interface Pass { pass: number; sound: Sound; at: number; wrongBars: readonly number[] }

interface Join { /** This many frames before the bar line the join is over. */ early: number; cost: number }

function powers({ channels }: Sound, from: number, to: number): { level: number; move: number } {
  let [level, move] = [0, 0];
  const [first, last] = [Math.max(1, from), Math.min(channels[0].length, to)];
  for (const x of channels) {
    for (let i = first; i < last; i += 1) {
      level += x[i] ** 2;
      move += (x[i] - x[i - 1]) ** 2;
    }
  }
  const frames = Math.max(1, (last - first) * channels.length);
  return { level: level / frames + 1e-12, move: move / frames + 1e-12 };
}
const db = (a: number, b: number): number => 10 * Math.log10(a / b);

/**
 * Whether one pass can go over into another at a bar line, which is at `a` in the first and at `b` in the second. Only where
 * a new note begins, or both are quiet: a note that is held over the line would break. And only when both sound alike there.
 */
function joinAt(one: Pass & { hits: readonly number[] }, a: number, two: Pass & { hits: readonly number[] }, b: number, bar: number): Join | null {
  const { join } = LIMITS;
  const { rate } = one.sound;
  const near = (hits: readonly number[], line: number): number[] => hits.map((hit) => hit - line).filter((away) => Math.abs(away) <= join.near * rate);
  const [oneHits, twoHits] = [near(one.hits, a), near(two.hits, b)];
  const early = oneHits.length + twoHits.length ? Math.max(0, Math.round(join.before * rate - Math.min(...oneHits, ...twoHits))) : 0;
  if (b - early - Math.round(join.seconds * rate) < 0) return null;
  const window = Math.round(join.window * rate);
  const [first, second] = [powers(one.sound, a - early - window, a - early), powers(two.sound, b - early - window, b - early)];
  const quiet = [[one, a, first], [two, b, second]] as const;
  const bothQuiet = quiet.every(([{ sound }, line, there]) => db(powers(sound, line - bar, line).level, there.level) >= join.quiet);
  if (bothQuiet) return { early, cost: 0 };
  if (!twoHits.length) return null;
  const level = Math.abs(db(first.level, second.level)) / join.level;
  const brightness = Math.abs(db(first.move / first.level, second.move / second.level)) / join.brightness;
  return level > 1 || brightness > 1 ? null : { early, cost: (level + brightness) / 2 };
}

/**
 * A loop from the good bars of several passes, like a singer's takes: they play the same bars at the same tempo. As few
 * changes as possible, and each on a bar line where it can hardly be heard. Null when there is no such way.
 */
async function putTogether(passes: readonly Pass[], bars: number, frames: number, pace: Pace): Promise<{ loop: Sound; from: number[] } | null> {
  if (passes.length < 2) return null;
  const { rate } = passes[0].sound;
  const lines = Array.from({ length: bars + 1 }, (_, bar) => Math.round((bar * frames) / bars));
  const all: (Pass & { hits: number[] })[] = [];
  for (const pass of passes) all.push({ ...pass, hits: (await findHits(pass.sound, pace)).map(({ at }) => Math.round(at * rate)) });
  const good = (p: number, bar: number): boolean => !all[p].wrongBars.includes(bar + 1);
  const seam = Math.min(Math.round(LIMITS.seam * rate), Math.floor(lines[1] / 4));
  const known = new Map<string, Join | null>();
  /** From pass `p` into pass `q` at the start of `bar`; the start of the first bar is where the loop comes round. */
  const change = (p: number, q: number, bar: number): Join | null => {
    const key = `${p} ${q} ${bar}`;
    let join = known.get(key);
    if (join === undefined) {
      join = joinAt(all[p], all[p].at + lines[bar || bars], all[q], all[q].at + lines[bar], lines[1]);
      known.set(key, join);
    }
    return join;
  };
  // The cheapest way through the bars for each pass it can begin with. A change costs more than any difference in sound.
  const best = { cost: Infinity, way: [] as number[] };
  const cost = (p: number, q: number, bar: number): number => {
    if (p === q) return bar || closes(all[p].sound, all[p].at, frames, seam) ? 0 : Infinity;
    const join = change(p, q, bar);
    return join ? 2 + join.cost : Infinity;
  };
  for (let first = 0; first < all.length; first += 1) {
    if (!good(first, 0)) continue;
    let sums = all.map((_, p) => (p === first ? 0 : Infinity));
    const cameFrom: number[][] = [];
    for (let bar = 1; bar < bars; bar += 1) {
      const row = all.map((_, q) => (good(q, bar)
        ? sums.reduce((least, sum, p) => { const total = sum + cost(p, q, bar); return total < least.total ? { total, p } : least; }, { total: Infinity, p: 0 })
        : { total: Infinity, p: 0 }));
      cameFrom.push(row.map(({ p }) => p));
      sums = row.map(({ total }) => total);
    }
    sums.forEach((sum, last) => {
      const total = sum + cost(last, first, 0);
      if (total >= best.cost) return;
      const way = [last];
      for (let bar = bars - 2; bar >= 0; bar -= 1) way.unshift(cameFrom[bar][way[0]]);
      Object.assign(best, { cost: total, way });
    });
    await pace((first + 1) / all.length);
  }
  const { way } = best;
  if (new Set(way).size < 2) return null;
  const channels = all[0].sound.channels.map((_, c) => {
    const out = new Float32Array(frames);
    way.forEach((p, bar) => out.set(all[p].sound.channels[c].subarray(all[p].at + lines[bar], all[p].at + lines[bar + 1]), lines[bar]));
    return out;
  });
  way.forEach((q, bar) => {
    const p = way[(bar + bars - 1) % bars];
    if (p === q) return;
    const { early } = change(p, q, bar) ?? { early: 0 };
    const [line, there, long] = [lines[bar || bars], all[q].at + lines[bar], Math.round(LIMITS.join.seconds * rate)];
    goOver(channels, line - early - long, all[q].sound.channels, there - early - long, long);
    channels.forEach((x, c) => x.set(all[q].sound.channels[c].subarray(there - early, there), line - early));
  });
  if (way[0] === way[bars - 1]) close(channels, all[way[0]].sound, all[way[0]].at, frames, seam);
  return { loop: { channels, rate }, from: way.map((p) => all[p].pass) };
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

const COUNTS = ['no', 'one', 'two', 'three', 'four', 'five', 'six'];
/** What to say about where a loop comes from, or nothing when it was played as it is. */
export function madeFrom({ passes }: Pick<MadeLoop, 'passes'>): string | null {
  const count = new Set(passes).size;
  return count < 2 ? null : `Put together from ${COUNTS[count] ?? count} passes.`;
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
  const speed = Math.abs(length - length / exact) < LIMITS.drift ? 1 : exact;

  const asMade = (loop: Sound, from: number[], found: Awaited<ReturnType<typeof judge>>, movedSemitones: number): MadeLoop => ({
    passes: from, wav: writeSound(loop), misses: found.misses, unknown: found.unknown,
    measured: { bpm: beat && rounded(plan.askedBpm / beat.ratio), offBeatMs: found.off, chordFit: found.fit, wrongBars: found.wrongBars, movedSemitones },
  });
  const made: MadeLoop[] = [];
  const usable: Pass[] = [];
  const passes = Math.floor((seconds - start + 0.005) / length);
  for (let pass = start < -0.005 ? 1 : 0; pass < passes; pass += 1) {
    const from = Math.max(0, start + pass * length);
    const low = Math.max(0, Math.round((from - ROLL_SEC) * rate));
    const raw = part(sound, low, Math.min(sound.channels[0].length, Math.round((from + length + ROLL_SEC) * rate)));
    const at = Math.max(0, Math.round((from * rate - low) / speed));
    let wide = await change(raw, speed, 0, tools);
    let loop = closeLoop(wide, at, frames);
    let found = await judge(loop, plan, beat, tools.pace);
    let moved = 0;
    if (found.semitones && PITCH_STEPS[Math.abs(found.semitones)]) {
      const other = await change(raw, speed, -found.semitones, tools);
      const otherLoop = closeLoop(other, at, frames);
      const again = await judge(otherLoop, plan, beat, tools.pace);
      if (!again.semitones && again.misses.length <= found.misses.length) {
        moved = -found.semitones;
        [wide, loop, found] = [other, otherLoop, again];
      }
    }
    made.push(asMade(loop, Array.from({ length: plan.bars }, () => pass), found, moved));
    if (found.misses.length <= (found.wrongBars.length ? 1 : 0) && !found.semitones) usable.push({ pass, sound: wide, at, wrongBars: found.wrongBars });
    await tools.pace((pass + 1) / passes);
  }
  if (!made.length) throw Error(`The sound that came back is shorter than ${plan.bars} bar${plan.bars === 1 ? '' : 's'}.`);
  // The first pass may begin softly and the last one end: with others to choose from, those come first.
  const edge = ({ passes: [pass] }: MadeLoop): number => Number(pass === 0 || pass === passes - 1);
  made.sort((a, b) => a.misses.length - b.misses.length || edge(a) - edge(b) || (b.measured.chordFit ?? 0) - (a.measured.chordFit ?? 0) || a.passes[0] - b.passes[0]);
  const loops = made.filter(({ misses }) => !misses.length).slice(0, LIMITS.offered);
  if (loops.length < LIMITS.wholeEnough) {
    const together = await putTogether(usable, plan.bars, frames, tools.pace);
    const found = together && await judge(together.loop, plan, beat, tools.pace);
    // It is measured like any other. One that misses is not even shown among the misses: it was never played like this.
    if (found && !found.misses.length) loops.push(asMade(together.loop, together.from, found, 0));
  }
  return {
    loops,
    missed: made.filter(({ misses }) => misses.length).slice(0, LIMITS.offered),
  };
}
