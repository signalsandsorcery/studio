import { readSound, writeSound, harvestLoops, closeLoop, madeFrom, type LoopHarvest } from '../cut';
import { findBeat, findHits, findNotes, compareHarmony } from '../measure';
import { chordsByBar, chordTones, describe as wordsFor, mostBars, partsAround, passesFor, planLoops, type LoopPlan, type LoopWish } from '../wish';
import { madeSound, madeWav, plainStretch, RATE, type Part } from './made-sound';

const pace = (): void => undefined;
const CHORDS = ['Am', 'F', 'C', 'G'];
const wish = (over: Partial<LoopWish> = {}): LoopWish => ({
  words: 'warm tape strings', bars: 4, bpm: 120, meter: '4/4', key: 'A', mode: 'minor', genre: null, around: [], drums: false, voice: false,
  chords: CHORDS.map((symbol, bar) => ({ symbol, startQn: 4 * bar, endQn: 4 * bar + 4 })), ...over,
});
function planOf(over: Partial<LoopWish> = {}): LoopPlan {
  const planned = planLoops(wish(over));
  if (!planned.ok) throw Error(planned.error);
  return planned.plan;
}
const harvest = (part: Partial<Part>, over: Partial<LoopWish> = {}): Promise<LoopHarvest> =>
  harvestLoops(madeWav({ chords: CHORDS, passes: 4, bpm: 120, ...part }), planOf(over), { stretch: plainStretch, pace });

describe('what is asked for', () => {
  it('sends key, tempo, meter and the chords bar by bar, written out often enough for several loops', () => {
    const { request, passes } = planOf();
    // 8 s a pass: eleven fit into 90 s, and a longer recording costs no more.
    expect(passes).toBe(11);
    expect(request).toMatchObject({ generation: 'song', bpm: 120, key: 'A minor', time_sig: '4/4', bar_count: 44, instrumental: true });
    expect((request.chord_timeline as unknown[]).slice(3, 6)).toEqual([
      { symbol: 'G', start_qn: 12, end_qn: 16 }, { symbol: 'Am', start_qn: 16, end_qn: 20 }, { symbol: 'F', start_qn: 20, end_qn: 24 }]);
  });

  it('cuts a chord at the bar lines, and begins a short progression again', () => {
    const two = [{ symbol: 'Dm', startQn: 0, endQn: 8 }, { symbol: 'G', startQn: 8, endQn: 10 }, { symbol: 'C', startQn: 10, endQn: 12 }];
    expect(chordsByBar(two, 4, 4).map(({ symbol, startQn, endQn }) => [symbol, startQn, endQn])).toEqual([
      ['Dm', 0, 4], ['Dm', 4, 8], ['G', 8, 10], ['C', 10, 12], ['Dm', 12, 16]]);
  });

  it('asks for the nearest whole tempo and keeps the project\'s own', () => {
    expect(planOf({ bpm: 92.5 })).toMatchObject({ bpm: 92.5, askedBpm: 93 });
  });

  it.each([[4, 22], [8, 11], [16, 5], [40, 2], [80, 2]])('a pass of %d s comes back %d times', (seconds, passes) => {
    const found = passesFor(seconds, 45);
    expect(found.passes).toBe(passes);
    expect(found.passes).toBe(found.written * Math.max(1, Math.ceil(45 / (found.written * seconds))));
  });

  it('refuses what the service cannot do, with the number that would work', () => {
    const error = (over: Partial<LoopWish>): string | null => { const planned = planLoops(wish(over)); return planned.ok ? null : planned.error; };
    expect(error({ words: ' ' })).toBe('Write what the loop should sound like.');
    expect(error({ bpm: 45 })).toBe('Loops can be made from 60 to 200 BPM. This project has 45.');
    expect(mostBars(60, '4/4')).toBe(22);
    expect(error({ bpm: 60, bars: 32 })).toBe('At this tempo a loop can have 22 bars or fewer.');
    expect(error({ words: 'x'.repeat(501) })).toBe('Use 500 characters or fewer.');
  });

  it('says that one layer is wanted, what to leave out and what already plays', () => {
    const note = (pitch: number): { pitch: number; startBeat: number; durationBeats: number; velocity: number } => ({ pitch, startBeat: 0, durationBeats: 1, velocity: 90 });
    const around = partsAround([
      { trackId: '1', role: 'drums', presetCategory: null, notesByChord: [{ chord: 'Am', chordRangeQn: [0, 4], notes: [note(36)] }] },
      { trackId: '2', role: 'bass', presetCategory: null, notesByChord: [{ chord: 'Am', chordRangeQn: [0, 4], notes: [note(33), note(45)] }] },
      { trackId: '3', role: 'pads', presetCategory: null, notesByChord: [] },
    ]);
    const text = wordsFor(wish({ around, genre: 'Lo-fi' }));
    expect(text).toMatch(/^One isolated layer for an existing track, not a full song: warm tape strings\. No drums and no percussion\. No voice\. No bass line\./);
    expect(text).toContain('Style of the track: Lo-fi');
    expect(text).toContain('Already playing, leave room for it: drums, bass A1 to A2, pads');
    expect(wordsFor(wish({ drums: true, voice: true }))).not.toMatch(/No drums|No voice/);
  });

  it('never cuts the person\'s words, and stays within the service\'s thousand characters', () => {
    const words = 'long words '.repeat(45).trim();
    const around = Array.from({ length: 60 }, (_, i) => ({ role: `part ${i}`, notes: [40, 60] as const }));
    const text = wordsFor(wish({ words, around }));
    expect(text).toContain(words);
    expect(text.length).toBeLessThanOrEqual(1000);
  });

  it.each([['Am', [9, 0, 4]], ['F#m7', [6, 9, 1, 4]], ['Bbmaj7', [10, 2, 5, 9]], ['G/B', [7, 11, 2]], ['Dsus4', [2, 7, 9]], ['Bdim', [11, 2, 5]], ['hello', null]])('knows the tones of %s', (symbol, tones) => {
    expect(chordTones(symbol)).toEqual(tones);
  });
});

describe('the loops', () => {
  it('are cut from each pass, exactly as long as their bars', async () => {
    const { loops, missed } = await harvest({});
    expect(missed).toEqual([]);
    expect(loops).toHaveLength(4);
    // The first pass and the last one come after the others.
    expect(loops.slice(0, 2).map(({ passes }) => passes[0]).sort()).toEqual([1, 2]);
    for (const { wav, unknown, measured } of loops) {
      expect(readSound(wav).channels[0]).toHaveLength(8 * RATE);
      expect(unknown).toEqual([]);
      expect(Math.abs(measured.offBeatMs ?? 99)).toBeLessThan(5);
    }
  });

  it('have the project\'s own tempo when the service could only be asked for a whole number', async () => {
    const { loops } = await harvest({ bpm: 93 }, { bpm: 92.5 });
    const { channels: [x], rate } = readSound(loops[0].wav);
    expect(x).toHaveLength(Math.round((16 * 60 * rate) / 92.5));
    // Played round and round it stays on the project's beat.
    const four = new Float32Array(4 * x.length);
    for (let n = 0; n < 4; n += 1) four.set(x, n * x.length);
    expect(findBeat(await findHits({ channels: [four], rate }, pace), 60 / 92.5, four.length / rate)?.ratio).toBeCloseTo(1, 3);
  });

  it('are stretched when the recording is one per cent slow', async () => {
    const { loops, missed } = await harvest({ bpm: 118.8 });
    expect(missed).toEqual([]);
    expect(loops[0].measured.bpm).toBe(118.8);
    expect(Math.abs(loops[0].measured.offBeatMs ?? 99)).toBeLessThan(10);
  });

  it('begin at the first bar when the recording begins late', async () => {
    const { loops } = await harvest({ late: 0.08 });
    expect(loops.length).toBeGreaterThan(2);
    const { channels: [x] } = readSound(loops[0].wav);
    const loudest = (from: number, to: number): number => x.subarray(from * RATE / 1000, to * RATE / 1000).reduce((a, b) => Math.max(a, Math.abs(b)), 0);
    expect(loudest(0, 15)).toBeGreaterThan(3 * loudest(480, 495));
  });

  it('begin at the first bar when a beat too many stands before it', async () => {
    // Four beats of the last chord first: the chords tell where the first bar is.
    const extra = madeSound({ chords: ['G'], passes: 1, bpm: 120, quarters: 1 });
    const rest = madeSound({ chords: CHORDS, passes: 4, bpm: 120 });
    const joined = { rate: RATE, channels: extra.channels.map((x, c) => Float32Array.from([...x, ...rest.channels[c]])) };
    const { loops } = await harvestLoops(writeSound(joined), planOf(), { stretch: plainStretch, pace });
    expect(loops.length).toBeGreaterThan(2);
    expect(loops[0].measured.wrongBars).toEqual([]);
  });

  it('are moved by one or two semitones when the whole recording is off by them', async () => {
    const { loops, missed } = await harvest({ semitones: 1 });
    expect(missed).toEqual([]);
    expect(loops[0].measured.movedSemitones).toBe(-1);
    const found = compareHarmony(await findNotes(readSound(loops[0].wav), pace), planOf().harmony, 0, 0.5, 4, false);
    expect(found).toMatchObject({ semitones: 0, wrongBars: [] });
    expect(readSound(loops[0].wav).channels[0]).toHaveLength(8 * RATE);
  });

  it('close without a jump', () => {
    const { channels: [x], rate } = madeSound({ chords: CHORDS, passes: 3, bpm: 120, hits: 0 });
    const frames = 8 * rate;
    const plain = x.slice(frames, 2 * frames);
    // A tone that does not come round in time would click where it is cut.
    const tone = x.map((value, i) => value + 0.3 * Math.sin((2 * Math.PI * 100.03 * i) / rate));
    const { channels: [closed] } = closeLoop({ channels: [tone], rate }, frames, frames);
    const steps = Array.from(closed, (value, i) => Math.abs(value - closed[(i + frames - 1) % frames]));
    expect(steps[0]).toBeLessThanOrEqual(steps.slice(1).reduce((most, step) => Math.max(most, step), 0));
    expect(closed).toHaveLength(plain.length);
  });
});

describe('what does not match is not offered', () => {
  const only = async (part: Partial<Part>, over: Partial<LoopWish> = {}): Promise<string[]> => {
    const { loops, missed } = await harvest(part, over);
    expect(loops).toEqual([]);
    return missed[0].misses;
  };
  it('another tempo', async () => expect(await only({ bpm: 126 })).toContain('Its tempo is 126 BPM, not 120.'));
  it('a pitch that is too far away', async () => expect(await only({ semitones: 5 })).toEqual([expect.stringMatching(/^It sounds \d semitones too (high|low)\.$/)]));
  it('other chords', async () => expect((await only({ chords: ['Am', 'E', 'C', 'G'] }))[0]).toBe('Other chords in bar 2.'));

  it('only the pass with the wrong bar', async () => {
    const { loops, missed } = await harvest({ instead: { 6: 'Eb' } });
    expect(loops.map(({ passes }) => passes[0]).sort()).toEqual([0, 2, 3]);
    expect(missed.map(({ passes, misses }) => [passes[0], misses])).toEqual([[1, ['Other chords in bar 3.']]]);
  });
});

describe('a loop put together', () => {
  /** Three passes, and each has another wrong bar: the second, the third, the fourth. */
  const instead = { 1: 'Eb', 6: 'Eb', 11: 'Eb' };

  it('takes the good bars when no whole pass matches, with as few changes as possible, and says so', async () => {
    const { loops, missed } = await harvest({ passes: 3, instead });
    expect(missed.map(({ measured }) => measured.wrongBars).sort()).toEqual([[2], [3], [4]]);
    expect(loops).toHaveLength(1);
    const [{ passes, wav, measured }] = loops;
    expect(measured.wrongBars).toEqual([]);
    expect(madeFrom(loops[0])).toBe('Put together from two passes.');
    passes.forEach((pass, bar) => expect(pass * 4 + bar in instead).toBe(false));
    // From bar to bar and round again: two changes are the fewest.
    expect(passes.filter((pass, bar) => pass !== passes[(bar + 3) % 4])).toHaveLength(2);
    expect(readSound(wav).channels[0]).toHaveLength(8 * RATE);
  });

  it('has no jump and no gap where it changes', async () => {
    const { loops: [{ wav }] } = await harvest({ passes: 3, instead });
    const { channels: [x], rate } = readSound(wav);
    const [whole] = (await harvest({ passes: 3 })).loops;
    const { channels: [played] } = readSound(whole.wav);
    const around = (y: Float32Array, line: number): number[] => Array.from({ length: Math.round(0.06 * rate) }, (_, i) => y[(line - Math.round(0.03 * rate) + i + y.length) % y.length]);
    const steps = (y: number[]): number => Math.max(...y.slice(1).map((value, i) => Math.abs(value - y[i])));
    const power = (y: number[]): number => y.slice(0, y.length / 2).reduce((sum, value) => sum + value * value, 0);
    for (let bar = 0; bar < 4; bar += 1) {
      const [here, there] = [around(x, bar * 2 * rate), around(played, bar * 2 * rate)];
      expect(steps(here)).toBeLessThan(1.5 * steps(there));
      expect(power(here)).toBeGreaterThan(0.5 * power(there));
    }
  });

  it('is not made when two whole passes match', async () => {
    const { loops } = await harvest({ passes: 4, instead: { 1: 'Eb', 6: 'Eb' } });
    expect(loops.map(madeFrom)).toEqual([null, null]);
  });

  it('comes after the one whole pass that matches', async () => {
    const { loops } = await harvest({ passes: 3, instead: { 1: 'Eb', 11: 'Eb' } });
    expect(madeFrom(loops[0])).toBeNull();
    expect(loops[0].passes).toEqual([1, 1, 1, 1]);
  });

  it('is not made of notes that are held over the bar line', async () => {
    const { loops } = await harvest({ passes: 3, hits: 0, instead });
    expect(loops).toEqual([]);
  });

  it('is not made when no pass has a bar right', async () => {
    const { loops } = await harvest({ passes: 3, instead: { 1: 'Eb', 5: 'Eb', 9: 'Eb' } });
    expect(loops).toEqual([]);
  });
});

describe('what nobody measured is said', () => {
  it('a pad has no attacks', async () => {
    const { loops } = await harvest({ hits: 0 });
    expect(loops[0].unknown).toEqual(['It has no clear attacks, so its tempo and beat were not checked.']);
    expect(loops[0].measured.bpm).toBeNull();
  });
  it('drums have no notes', async () => {
    const { loops } = await harvest({ drums: true }, { drums: true });
    expect(loops[0].unknown).toEqual(['It has no clear notes, so its chords were not checked.']);
  });
  it('a voice', async () => expect((await harvest({}, { voice: true })).loops[0].unknown).toEqual(['A voice cannot be checked.']));
});

describe('a recording without a loop', () => {
  it('is too short', async () => {
    await expect(harvest({ chords: ['Am', 'F'], passes: 1 })).rejects.toThrow('The sound that came back is shorter than 4 bars.');
  });
  it('is no sound', async () => {
    await expect(harvestLoops(new TextEncoder().encode('<html>no</html>'), planOf(), { stretch: plainStretch, pace })).rejects.toThrow('The sound that came back cannot be read.');
  });
  it('stops when it is told to', async () => {
    const stop = (): void => { throw Error('stopped'); };
    await expect(harvestLoops(madeWav({ chords: CHORDS, passes: 2, bpm: 120 }), planOf(), { stretch: plainStretch, pace: stop })).rejects.toThrow('stopped');
  });
});
