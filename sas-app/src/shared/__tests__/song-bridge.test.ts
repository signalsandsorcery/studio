/**
 * What the service for transitions is sent, and what is taken from its answer.
 * @jest-environment node
 */
import { createHash } from 'crypto';
import { describe, expect, it } from '@jest/globals';
import { bridgeAudition, bridgeBars, bridgeContext, bridgeRequest, chordForService, offBeatMs, readBridge, sanitizeBridgeProvenance, stereoWav, withEdges } from '../sasplay/song-bridge';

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
  it('a transition is not longer than the player takes, and 4 bars works down to 60 BPM in 4/4', () => {
    expect(bridgeBars(BAR)).toEqual([1, 2, 4]);
    expect(bridgeBars((4 * 60 * RATE) / 89)).toEqual([1, 2, 4]);
    expect(bridgeBars(4 * RATE)).toEqual([1, 2, 4]);
    expect(bridgeBars(6 * RATE)).toEqual([1, 2]);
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
  it('attenuates loud bridges and never applies positive makeup gain (v3 provenance)', async () => {
    const loud = await readBridge(answer(tone(4 * BAR, 12_000), 3 * BAR), context, RATE / 2, now);
    expect(loud.bridge.provenance.approveGainDb).toBeCloseTo(-6.02, 1);
    expect(loud.quiet).toBe(false);
    expect(loudest(loud.bridge.channels[0])).toBeCloseTo(6000, -2);

    // -12 dB quieter bridge (1500 vs 6000) is NOT boosted; positive approveGainDb is omitted and quiet=true is flagged
    const soft = await readBridge(answer(tone(4 * BAR, 1500), 3 * BAR), context, RATE / 2, now);
    expect(soft.quiet).toBe(true);
    expect(soft.bridge.provenance.approveGainDb).toBeUndefined();
    expect(loudest(soft.bridge.channels[0])).toBeCloseTo(1500, -2);

    // Near-silent bridge (-26 dB: 300 vs 6000) also remains unboosted and flags quiet=true
    const nearSilent = await readBridge(answer(tone(4 * BAR, 300), 3 * BAR), context, RATE / 2, now);
    expect(nearSilent.bridge.provenance.approveGainDb).toBeUndefined();
    expect(nearSilent.quiet).toBe(true);
    expect(loudest(nearSilent.bridge.channels[0])).toBeCloseTo(300, -2);
  });

  it('supports 3/4 waltz meter alongside 4/4 in bridge context and requests', async () => {
    const bar34 = (3 * 60 * RATE) / 120;
    const waltzSong = tone(20 * bar34, 6000);
    const waltzPlace = { start: 0, at: 8 * bar34, next: 8 * bar34, end: 16 * bar34, bar: bar34 };
    const ctx34 = bridgeContext(waltzSong, waltzPlace, 2);
    expect(ctx34.bars).toEqual({ before: 4, gap: 2, after: 4 });
    expect(ctx34.gap).toEqual([4 * bar34, 6 * bar34]);
    const req34 = await bridgeRequest(ctx34, {
      type: 'drum-fill',
      bpm: 120,
      meter: '3/4',
      keys: { from: 'D minor', to: 'F major' },
      chords: ['Dm', 'F'],
    });
    expect(Buffer.from(req34.body).toString('latin1')).toContain('"meter":"3/4"');
  });

  it('carries Scene A drum transients and harmonic wash across the entry seam on multi-harmonic musical audio without positive boost', async () => {
    // Build a multi-harmonic + drum-transient musical song (kick+hat hits every beat + 3-note chord)
    const makeMusical = (frames: number): [Int16Array, Int16Array] => {
      const l = new Int16Array(frames);
      const r = new Int16Array(frames);
      const beat = RATE / 2;
      for (let i = 0; i < frames; i += 1) {
        const chord =
          2800 * Math.sin((2 * Math.PI * 220 * i) / RATE) +
          2200 * Math.sin((2 * Math.PI * 261.63 * i) / RATE) +
          1800 * Math.sin((2 * Math.PI * 329.63 * i) / RATE);
        const inBeat = i % beat;
        const kick = inBeat < 3600 ? 9500 * Math.sin((2 * Math.PI * 62 * inBeat) / RATE) * Math.exp(-inBeat / 900) : 0;
        const hat = inBeat < 1200 ? ((Math.sin(i * 12.9898) * 43758.5453) % 1) * 4500 * Math.exp(-inBeat / 350) : 0;
        const sample = Math.max(-32768, Math.min(32767, Math.round(chord + kick + hat)));
        l[i] = sample;
        r[i] = sample;
      }
      return [l, r];
    };
    const musicalSong = makeMusical(20 * BAR);
    const musicalCtx = bridgeContext(musicalSong, place, 2);
    // Simulate a raw Lyria return that dropped the drums in bar 1 and returned ~12 dB quieter pad chords
    const quietPadClip = ((): [Int16Array, Int16Array] => {
      const frames = 4 * BAR;
      const side = Int16Array.from({ length: frames }, (_, i) =>
        Math.round(
          700 * Math.sin((2 * Math.PI * 261.63 * i) / RATE) +
            550 * Math.sin((2 * Math.PI * 392.0 * i) / RATE) +
            450 * Math.sin((2 * Math.PI * 523.25 * i) / RATE),
        ),
      );
      return [side, side.slice()];
    })();

    const { bridge, quiet } = await readBridge(answer(quietPadClip, 3 * BAR), musicalCtx, RATE / 2, now, 'filter-sweep');
    expect(bridge.channels[0]).toHaveLength(2 * BAR);
    expect(bridge.provenance.approveGainDb).toBeUndefined();
    expect(quiet).toBe(true);
    // Entry seam blend carries Scene A's tail across the first 250 ms smoothly without clipping.
    expect(loudest(bridge.channels[0])).toBeLessThan(32768);
    expect(loudest(bridge.channels[0])).toBeGreaterThan(0);
  }, 30_000);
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
    const out = bridgeAudition(context, bridge, BAR);
    expect(out).toHaveLength(44 + 6 * BAR * 4);
  });
  it('supports one-sided Silence-to-Scene intros and Scene-to-Silence outros with smooth fades and one-sided auditions', async () => {
    const introPlace = { start: 0, at: 0, next: 8 * BAR, end: 16 * BAR, bar: BAR, edge: { from: 'silence' as const, to: 'scene' as const } };
    const introCtx = bridgeContext(song, introPlace, 2);
    expect(introCtx.bars).toEqual({ before: 0, gap: 2, after: 4 });
    expect(introCtx.gap).toEqual([0, 2 * BAR]);
    const introReq = await bridgeRequest(introCtx, {
      type: 'inpaint',
      bpm: 120,
      meter: '4/4',
      keys: { from: null, to: 'F minor' },
      chords: [],
      afterChords: ['Fm', 'Fm', 'Gb', 'Gb'],
      edge: { from: 'silence', to: 'scene' },
    });
    const introBody = Buffer.from(introReq.body).toString('latin1');
    expect(introBody).toContain('"key":{"from":null,"to":"F minor"}');
    expect(introBody).toContain('"afterChords":["Fm","Fm","Gb","Gb"]');
    expect(introBody).not.toContain('"beforeChords"');
    const { bridge: introBridge } = await readBridge(answer(tone(3 * BAR, 6000), 0), introCtx, RATE / 2, now, 'inpaint');
    expect(introBridge.channels[0]).toHaveLength(2 * BAR);
    // Smooth fade-in from digital silence at frame 0
    expect(introBridge.channels[0][0]).toBe(0);
    // Audition has [2-bar intro + 480-sample overlap + 2 bars after - 480] = 4 bars total
    expect(bridgeAudition(introCtx, introBridge, BAR)).toHaveLength(44 + 4 * BAR * 4);

    const outroPlace = { start: 0, at: 8 * BAR, next: 8 * BAR, end: 8 * BAR, bar: BAR, edge: { from: 'scene' as const, to: 'silence' as const } };
    const outroCtx = bridgeContext(song, outroPlace, 4);
    expect(outroCtx.bars).toEqual({ before: 4, gap: 4, after: 0 });
    expect(outroCtx.gap).toEqual([4 * BAR, 8 * BAR]);
    const outroReq = await bridgeRequest(outroCtx, {
      type: 'inpaint',
      bpm: 120,
      meter: '4/4',
      keys: { from: 'Ab major', to: null },
      chords: [],
      beforeChords: ['Ab', 'Ab', 'Eb', 'Fm'],
      edge: { from: 'scene', to: 'silence' },
    });
    const outroBody = Buffer.from(outroReq.body).toString('latin1');
    expect(outroBody).toContain('"key":{"from":"Ab major","to":null}');
    expect(outroBody).toContain('"beforeChords":["Ab","Ab","Eb","Fm"]');
    expect(outroBody).not.toContain('"afterChords"');
    const { bridge: outroBridge } = await readBridge(answer(tone(5 * BAR, 6000), 3 * BAR), outroCtx, RATE / 2, now, 'inpaint');
    expect(outroBridge.channels[0]).toHaveLength(4 * BAR);
    // Smooth release taper to digital silence at final frame
    expect(Math.abs(outroBridge.channels[0][4 * BAR - 1])).toBeLessThanOrEqual(2);
    // Audition has [2 bars before + 4-bar outro] = 6 bars total
    expect(bridgeAudition(outroCtx, outroBridge, BAR)).toHaveLength(44 + 6 * BAR * 4);
  });
  it('sanitizes stored provenance so positive or zero approveGainDb is omitted while valid negative attenuation is kept to 2 decimals', () => {
    const base = {
      model: 'm',
      prompt: 'p',
      generatedAt: '2026-12-30T18:00:00Z',
      sourceOptionSha256: 'a'.repeat(64),
      approvedBridgeSha256: 'b'.repeat(64),
    };
    expect(Object.hasOwn(sanitizeBridgeProvenance({ ...base, approveGainDb: 5.42 }), 'approveGainDb')).toBe(false);
    expect(Object.hasOwn(sanitizeBridgeProvenance({ ...base, approveGainDb: 0 }), 'approveGainDb')).toBe(false);
    expect(Object.hasOwn(sanitizeBridgeProvenance({ ...base, approveGainDb: -0.001 }), 'approveGainDb')).toBe(false);
    expect(sanitizeBridgeProvenance({ ...base, approveGainDb: -4.256 }).approveGainDb).toBe(-4.26);
    expect(sanitizeBridgeProvenance({ ...base, approveGainDb: -24 }).approveGainDb).toBe(-24);
    expect(Object.hasOwn(sanitizeBridgeProvenance({ ...base, approveGainDb: -24.5 }), 'approveGainDb')).toBe(false);
  });
});
