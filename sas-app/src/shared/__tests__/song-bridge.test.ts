/**
 * What the service for transitions is sent, and what is taken from its answer.
 * @jest-environment node
 */
import { createHash } from 'crypto';
import { describe, expect, it } from '@jest/globals';
import { bridgeAudition, bridgeBars, bridgeContext, bridgeRequest, chordForService, offBeatMs, readBridge, stereoWav, withEdges } from '../sasplay/song-bridge';

const RATE = 48_000;
const BAR = 2 * RATE;
const tone = (frames: number, level: number): [Int16Array, Int16Array] => {
  const side = Int16Array.from({ length: frames }, (_, i) => Math.round(level * Math.sin(i / 8)));
  return [side, side.slice()];
};
const loudest = (side: Int16Array): number => side.reduce((most, value) => Math.max(most, value), 0);
/** As bytes: comparing long arrays value by value takes minutes. */
const same = (a: ArrayBufferView, b: ArrayBufferView): boolean => Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
const song = tone(20 * BAR, 6000);
const place = { start: 0, at: 8 * BAR, next: 8 * BAR, end: 16 * BAR, bar: BAR };
const answer = (channels: [Int16Array, Int16Array], first: number, over: object = {}) => ({
  audio_content: Buffer.from(stereoWav(channels)).toString('base64'), clip_frames: [first, first + channels[0].length], model: 'm', prompt_used: 'p', result_sha256: 'a'.repeat(64), ...over,
});
const now = new Date('2026-01-02T03:04:05.678Z');

describe('the music around a transition', () => {
  it('is four bars of each side as they are, with silence between them', () => {
    const { bars, gap, channels } = bridgeContext(song, place, 2);
    expect(bars).toEqual({ before: 4, gap: 2, after: 4 });
    expect(gap).toEqual([4 * BAR, 6 * BAR]);
    expect(same(channels[0].subarray(0, gap[0]), song[0].subarray(4 * BAR, 8 * BAR))).toBe(true);
    expect(channels[0].subarray(...gap).every((value) => value === 0)).toBe(true);
    expect(same(channels[0].subarray(gap[1]), song[0].subarray(8 * BAR, 12 * BAR))).toBe(true);
  });
  it('is what a short section has, and at a slow tempo what fits into 50 seconds', () => {
    expect(bridgeContext(song, { ...place, start: 7 * BAR }, 1).bars).toEqual({ before: 1, gap: 1, after: 4 });
    const slow = 6 * RATE;
    const { bars, channels } = bridgeContext(tone(8 * slow, 6000), { start: 0, at: 4 * slow, next: 4 * slow, end: 8 * slow, bar: slow }, 1);
    expect(bars).toEqual({ before: 3, gap: 1, after: 4 });
    expect(channels[0].length).toBeLessThanOrEqual(50 * RATE);
    expect(() => bridgeContext(song, { ...place, start: 7.5 * BAR }, 1)).toThrow('a whole bar');
  });
  it('keeps to the bar lines where a bar is not a whole number of frames', () => {
    const bar = (4 * 60 * RATE) / 97;
    const { gap, channels } = bridgeContext(song, { start: 0, at: Math.round(5 * bar), next: Math.round(5 * bar), end: Math.round(10 * bar), bar }, 2);
    expect([...gap, channels[0].length]).toEqual([4, 6, 10].map((bars) => Math.round(bars * bar)));
  });
  it('a transition is not longer than the player takes', () => {
    expect(bridgeBars(BAR)).toEqual([1, 2, 4]);
    expect(bridgeBars(4 * RATE)).toEqual([1, 2]);
  });
  it('chords are written as the service reads them', () => {
    expect(['C:maj', 'A:min', 'F#:min7', 'Bb:maj7', 'G:7', 'D:min/b3', 'Em7', 'N'].map(chordForService)).toEqual(['C', 'Am', 'F#m7', 'Bbmaj7', 'G7', 'Dm', 'Em7', null]);
  });
  it('goes out with its checksum, the same every time', async () => {
    const context = bridgeContext(song, place, 1);
    const wish = { type: 'riser' as const, bpm: 120, meter: '4/4', keys: { from: 'A minor', to: 'C major' }, chords: ['Am'] };
    const { body, contentType, contextSha256 } = await bridgeRequest(context, wish);
    const wav = Buffer.from(stereoWav(context.channels));
    expect(contextSha256).toBe(createHash('sha256').update(wav).digest('hex'));
    expect(Buffer.from(body).includes(wav)).toBe(true);
    expect(Buffer.from(body).toString('latin1').endsWith(`\r\n--${contentType.split('boundary=')[1]}--\r\n`)).toBe(true);
    expect(same((await bridgeRequest(context, wish)).body, body)).toBe(true);
  });
});

describe('the answer', () => {
  const context = bridgeContext(song, place, 2);
  it('gives exactly the bars that were silent', async () => {
    const clip = tone(4 * BAR, 6000);
    const { bridge, quiet } = await readBridge(answer(clip, 3 * BAR), context, RATE / 2, now);
    expect(same(bridge.channels[0], clip[0].slice(BAR, 3 * BAR))).toBe(true);
    expect(quiet).toBe(false);
    expect(bridge.provenance).toEqual({
      model: 'm', prompt: 'p', generatedAt: '2026-01-02T03:04:05Z', sourceOptionSha256: 'a'.repeat(64),
      approvedBridgeSha256: createHash('sha256').update(stereoWav(bridge.channels)).digest('hex'),
    });
  });
  it('is lowered when it is louder than both sides, never raised, and a quiet one is named', async () => {
    const loud = await readBridge(answer(tone(4 * BAR, 12_000), 3 * BAR), context, RATE / 2, now);
    expect(loud.bridge.provenance.approveGainDb).toBeCloseTo(-6.02, 1);
    expect(loudest(loud.bridge.channels[0])).toBeCloseTo(6000, -2);
    const soft = await readBridge(answer(tone(4 * BAR, 1500), 3 * BAR), context, RATE / 2, now);
    expect(soft).toMatchObject({ quiet: true });
    expect(soft.bridge.provenance.approveGainDb).toBeUndefined();
    expect(loudest(soft.bridge.channels[0])).toBe(1500);
  });
  it.each<[string, Record<string, unknown>]>([
    ['no sound', { audio_content: 'bm8=' }],
    ['a sound that is too short', answer(tone(2 * BAR, 100), 3 * BAR)],
    ['a sound that starts too late', answer(tone(4 * BAR, 100), 5 * BAR)],
    ['no place', { clip_frames: null }],
    ['no checksum', { result_sha256: 'x' }],
  ])('with %s is refused', async (_, over) => {
    await expect(readBridge({ ...answer(tone(4 * BAR, 100), 3 * BAR), ...over }, context, RATE / 2, now)).rejects.toThrow('cannot be used');
  });
});

describe('the hits of a transition', () => {
  /** A drum on every beat, `late` ms late on the bar lines, over a held tone. */
  const drums = (late: number, more: number[] = []): [Int16Array, Int16Array] => {
    const sound = tone(4 * BAR, 300);
    const at = [...Array.from({ length: 16 }, (_, beat) => (beat * RATE) / 2 + (beat % 4 ? 0 : (late * RATE) / 1000)), ...more];
    for (const from of at) for (let i = 0; i < 4000; i += 1) for (const side of sound) if (from + i >= 0 && from + i < side.length) side[from + i] += Math.round(12_000 * Math.sin(i / 5) * Math.exp(-i / 800));
    return sound;
  };
  const lines = [BAR, 2 * BAR, 3 * BAR];
  it.each([0, 12, 35, -40])('%i ms off the bar lines', (late) => {
    expect(Math.abs(offBeatMs(drums(late), lines, RATE / 2)! - Math.abs(late))).toBeLessThanOrEqual(5);
  });
  it('a sixteenth before the bar line is no late hit, and a sound without hits says nothing', () => {
    expect(offBeatMs(drums(0, lines.map((line) => line - RATE / 8)), lines, RATE / 2)).toBeLessThanOrEqual(5);
    expect(offBeatMs(tone(4 * BAR, 6000), lines, RATE / 2)).toBeNull();
  });
  it('come with the answer', async () => {
    const context = bridgeContext(song, place, 2);
    expect((await readBridge(answer(drums(35), 3 * BAR), context, RATE / 2, now)).offMs).toBeGreaterThan(20);
    expect((await readBridge(answer(drums(0), 3 * BAR), context, RATE / 2, now)).offMs).toBeLessThanOrEqual(5);
  });
});

describe('where a transition meets the sections', () => {
  it('it fades over 2 ms, and the next section starts on its beat', async () => {
    const [bridge, head] = [tone(BAR, 9000), tone(480, 7000)];
    const [left] = withEdges(bridge, head);
    expect(left).toHaveLength(BAR + 480);
    expect(same(left.subarray(96, BAR - 96), bridge[0].subarray(96, BAR - 96))).toBe(true);
    expect(same(left.subarray(BAR + 48), head[0].subarray(48))).toBe(true);
    expect(Math.abs(left[BAR - 1])).toBeLessThan(100);
  });
  it('is listened to with two bars on each side', async () => {
    const context = bridgeContext(song, place, 2);
    const { bridge } = await readBridge(answer(tone(4 * BAR, 6000), 3 * BAR), context, RATE / 2, now);
    expect(bridgeAudition(context, bridge, BAR)).toHaveLength(44 + 6 * BAR * 4);
  });
});
