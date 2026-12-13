/**
 * The phone's player (S-198) on a fake AudioContext that records what's
 * scheduled: sample-exact starts within the look-ahead, each voice once;
 * row M / S moves a track gain and reschedules nothing; the loop wraps and
 * the loop start's voices come round again; a seek / pause stops what plays;
 * a stem not decoded yet is skipped and loads.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { applyOps, type ArrangementContract, type Op, type SceneCatalog, type TrackId } from '@signalsandsorcery/arranger-contract';

import { LiveEngine, LOOK_S } from '../engine';
import { liveVoices, livePlan, voicesBetween } from '../plan';
import { StemCache, type PcmBuffer } from '../stemCache';

const FIXTURES = resolve(__dirname, '../../../../contract/fixtures/literal');
const read = <T,>(rel: string): T => JSON.parse(readFileSync(resolve(FIXTURES, rel), 'utf8')) as T;
const CATALOG = read<SceneCatalog>('catalog.json');
const CONTRACT = read<ArrangementContract>('paint/contract.json');
const DOC = applyOps(null, read<Op[]>('paint/ops.json')).doc!;
const SR = 48000;
const T = (s: string) => s as TrackId;

class Param {
  value = 1;
  events: Array<[string, number, number]> = [];
  setValueAtTime(v: number, t: number) {
    this.events.push(['set', v, t]);
  }
  linearRampToValueAtTime(v: number, t: number) {
    this.events.push(['ramp', v, t]);
  }
  setTargetAtTime(v: number, t: number) {
    this.events.push(['target', v, t]);
    this.value = v;
  }
  cancelScheduledValues() {}
}
class Gain {
  gain = new Param();
  to: unknown = null;
  connect(t: unknown) {
    this.to = t;
  }
  disconnect() {}
}
class Source {
  buffer: unknown = null;
  started: [number, number, number] | null = null;
  stopped = false;
  to: unknown = null;
  onended: (() => void) | null = null;
  connect(t: unknown) {
    this.to = t;
  }
  disconnect() {}
  start(when: number, offset = 0, duration = 0) {
    this.started = [when, offset, duration];
  }
  stop() {
    this.stopped = true;
  }
}
class Context {
  currentTime = 0;
  sampleRate = SR;
  state = 'suspended';
  destination = {};
  sources: Source[] = [];
  async resume() {
    this.state = 'running';
  }
  async suspend() {}
  createGain() {
    return new Gain();
  }
  createBufferSource() {
    const s = new Source();
    this.sources.push(s);
    return s;
  }
  createBuffer(channels: number, length: number, sampleRate: number): PcmBuffer {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return { length, sampleRate, numberOfChannels: channels, getChannelData: (c) => data[c] };
  }
}

/** A long enough silent stem for every hash (decoding is instant here). */
async function setup(opts: { preload?: boolean } = {}) {
  const context = new Context();
  const fetched: string[] = [];
  const stems = new StemCache({
    sampleRate: SR,
    fetchBytes: async (url) => {
      fetched.push(url);
      return new ArrayBuffer(8);
    },
    decode: async () => ({ length: SR * 60, sampleRate: SR, numberOfChannels: 2, getChannelData: () => new Float32Array(SR * 60) }),
  });
  const hashes = Object.values(CONTRACT.stem_refs).map((r) => r.content_hash);
  stems.setSources({ wav: Object.fromEntries(hashes.map((h) => [h, `wav/${h}`])) });
  if (opts.preload !== false) for (const h of hashes) await stems.load(h);
  const engine = new LiveEngine({ context, stems, setInterval: () => 1, clearInterval: () => undefined });
  const plan = livePlan(DOC, CATALOG, { bpm: 120, sampleRate: SR, stemRefs: CONTRACT.stem_refs });
  engine.setPlan(plan);
  return { context, engine, stems, fetched, plan, voices: liveVoices(plan) };
}
const started = (c: Context) => c.sources.filter((s) => s.started);

describe('scheduling', () => {
  it('play: every voice sounding in the first second, at its exact time and offset; each once as time moves on', async () => {
    const { context, engine, voices } = await setup();
    await engine.play(0);
    const t0 = 0.06;
    const first = voicesBetween(voices, 0, LOOK_S * SR);
    expect(started(context).length).toBe(first.length);
    const v = first[0];
    expect(started(context)[0].started).toEqual([t0 + v.startFrame / SR, v.offsetFrame / SR, Math.min(v.lengthFrames, SR * 60) / SR]);
    context.currentTime = 4;
    engine.tick();
    const until = (4 - t0 + LOOK_S) * SR;
    const expected = voices.filter((x) => x.startFrame < until).length;
    expect(started(context).length).toBe(expected);
    engine.tick();
    expect(started(context).length).toBe(expected); // nothing twice
  });

  it("row M / S: the track's gain goes to 0 at once; nothing is rescheduled", async () => {
    const { context, engine } = await setup();
    await engine.play(0);
    const before = context.sources.length;
    const muted = applyOps(DOC, [{ op: 'set_track_mute', trackId: T('t_a_kick'), muted: true }], { catalog: CATALOG }).doc!;
    engine.setPlan(livePlan(muted, CATALOG, { bpm: 120, sampleRate: SR, stemRefs: CONTRACT.stem_refs }));
    expect(context.sources.length).toBe(before);
    expect(context.sources.some((s) => s.stopped)).toBe(false);
    const kick = context.sources.find((s) => s.started && (s.to as Gain).to && ((s.to as Gain).to as Gain).gain.events.some((e) => e[0] === 'target' && e[1] === 0));
    expect(kick).toBeDefined();
  });

  it('the loop wraps: its first voices come round again one loop later', async () => {
    const { context, engine, voices } = await setup();
    const end = 2 * SR; // a 2 s loop over the start
    engine.setLoop({ start: 0, end });
    await engine.play(0);
    context.currentTime = 1.5;
    engine.tick(); // the look-ahead now reaches past 2 s: the loop start again
    const firstAtZero = voices.find((v) => v.startFrame === 0)!;
    const starts = started(context).filter((s) => s.started![1] === firstAtZero.offsetFrame / SR).map((s) => Number(s.started![0].toFixed(4)));
    expect(starts).toContain(Number((0.06 + end / SR).toFixed(4)));
    // Nothing runs past the loop's end.
    for (const s of started(context)) expect(s.started![2]).toBeLessThanOrEqual(2 + 1e-9);
  });

  it('a seek stops what plays and starts from there; pause stops and keeps the place', async () => {
    const { context, engine } = await setup();
    await engine.play(0);
    const playing = started(context).length;
    engine.seek(10 * SR);
    expect(context.sources.slice(0, playing).every((s) => s.stopped)).toBe(true);
    expect(started(context).length).toBeGreaterThan(playing);
    context.currentTime = 0.56;
    engine.pause();
    expect(engine.state).toBe('paused');
    expect(Math.round(engine.position() / SR * 10) / 10).toBe(10.5);
    expect(context.sources.every((s) => s.stopped || !s.started)).toBe(true);
  });

  it('a loop set while the playhead is outside it moves playback into it (as the mix player does)', async () => {
    const { context, engine } = await setup();
    await engine.play(30 * SR);
    context.currentTime = 0.5;
    engine.setLoop({ start: 0, end: 4 * SR });
    expect(engine.position()).toBeLessThan(4 * SR);
    engine.pause();
    engine.setLoop({ start: 8 * SR, end: 12 * SR });
    expect(engine.position()).toBe(8 * SR);
  });

  it('a stem not decoded yet is skipped, and loads', async () => {
    const { context, engine, fetched } = await setup({ preload: false });
    await engine.play(0);
    expect(started(context).length).toBe(0);
    expect(fetched.length).toBeGreaterThan(0);
  });
});
