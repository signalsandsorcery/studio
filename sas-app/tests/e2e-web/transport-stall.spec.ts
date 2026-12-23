import { createHash } from 'node:crypto';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';

// A dry mono PCM click with exactly one nonzero sample at frame zero.
function impulse(rate: number) {
  const data = Buffer.alloc(46);
  data.write('RIFF');
  data.writeUInt32LE(38, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(2, 40);
  data.writeInt16LE(16384, 44);
  return data;
}

// Tap Studio's real per-track PCM before the master limiter. The independent
// processor has no score, tempo, expected positions or transport messages.
const recorder = `
class Capture extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.last = -Infinity;
    this.impulse = processorOptions.impulse;
    this.clock = processorOptions.clock;
  }
  process(inputs, outputs) {
    // The audio thread's own clock with the wall time of each block, so a stall can be measured from outside the page.
    if (this.clock) this.port.postMessage([Date.now(), currentFrame]);
    const samples = inputs[0][0];
    if (samples) {
      for (let i = 0; i < samples.length; i++) {
        if (Math.abs(samples[i]) < 1e-9) continue;
        const frame = currentFrame + i;
        // Distinguish separated synth attacks from waveform zero crossings.
        if (this.impulse || frame - this.last > 32) this.port.postMessage(frame);
        this.last = frame;
      }
    }
    // Silence the test output.
    return true;
  }
}
registerProcessor('capture-timing', Capture);
`;

for (const [rate, meter, steps, pulse, tracks] of [
  [44100, '4/4', 16, 4, 2], [48000, '4/4', 16, 4, 2],
  [44100, '3/4', 12, 4, 2], [48000, '7/8', 14, 2, 2],
  [48000, '4/4', 16, 4, 16], [96000, '4/4', 16, 4, 64],
] as const) {
  const stress = tracks > 2;
  const load = stress ? ` stress ${tracks} tracks` : '';
  test(`Studio loops on exact audio frames through main-thread stalls at ${rate} Hz in ${meter}${load} @web`, async ({ page, webLabUrl }) => {
    test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
    test.skip(stress && process.env.WEB_STUDIO_STRESS !== '1', 'Opt in to dense 16-note synth chords');
    // At 123 BPM, 1,230 beats gives a ten-minute real-time drift run.
    const beats = process.env.WEB_STUDIO_LONG_STALL === '1' && meter === '4/4' ? 1230 : 10;
    test.setTimeout(60000 + beats * 500);
    const wav = impulse(rate);
    await page.route('**/studio/sampler/packs.json', route => route.fulfill({ json: [{
      category: 'drums', format: 'wav', packId: 'impulse', byteSize: wav.length, baseUrl: '/studio/sampler/',
      sha256: createHash('sha256').update(wav).digest('hex'),
      slices: { pulse: { offsetBytes: 0, lengthBytes: wav.length, label: 'kick' } },
    }] }));
    await page.route('**/studio/sampler/impulse.wav', route => route.fulfill({ body: wav, contentType: 'audio/wav' }));
    await page.addInitScript(sampleRate => {
      window.AudioContext = class extends AudioContext {
        constructor(options?: AudioContextOptions) {
          super({ ...options, sampleRate });
          Object.assign(window, { captureContext: this });
        }
      };
    }, rate);
    const errors = await launchStudio(page, { url: webLabUrl, e2eTestMode: true, dismissModal: false });
    await page.waitForFunction(() => !!(window as unknown as { electronAPI?: { binding?: unknown } }).electronAPI?.binding);
    const bpm = 123;
    const result = await page.evaluate(async ({ recorder, bpm, beats, meter, steps, pulse, tracks }) => {
      type Api = {
        binding: { newProject(data: { name: string }): Promise<{ success: boolean }> };
        projectBinding: { getCurrentProject(): Promise<{ project: { activeSceneId: string } }> };
        scene: { setTimeSignature(id: string, ts: string): Promise<{ success: boolean }> };
        pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[]): Promise<T> };
        engine: { start(): Promise<string>; play(): Promise<{ success: boolean }>; stop(): Promise<unknown> };
      };
      const win = window as unknown as {
        electronAPI: Api;
        captureContext: AudioContext;
        __SAS_BROWSER_AUDIO__: {
          setTempo(tempo: number): void; setMetronomeEnabled(enabled: boolean): void; setMuted(muted: boolean): void;
        };
      };
      const api = win.electronAPI;
      if (!(await api.binding.newProject({ name: 'Stall timing' })).success) throw Error('New project failed');
      const odd = meter !== '4/4';
      if (odd) {
        const {project} = await api.projectBinding.getCurrentProject();
        if (!(await api.scene.setTimeSignature(project.activeSceneId, meter)).success) throw Error('Meter change failed');
      }
      const invoke = api.pluginHost.invoke.bind(api.pluginHost);
      const drum = '@signalsandsorcery/drum-generator';
      // A panel holds 16 tracks in a scene, so the synths of the dense songs fill one panel after the other.
      const synths = ['synth', 'bass', 'pad', 'arp'].map(kind => `@signalsandsorcery/${kind}-generator`);
      const { id: click } = await invoke<{ id: string }>(drum, 'createTrack', [{ name: 'Impulse', role: 'kick' }]);
      const notes = Array.from({ length: steps }, (_, i) => ({
        pitch: 60, startBeat: i / 4, durationBeats: 0.05, velocity: 110,
      }));
      await invoke(drum, 'writeMidiClip', [click, { notes }]);
      await invoke(drum, 'setTrackDrumKit', [click, { samplePath: 'opfs://browser-packs/kick/pulse.wav' }]);
      const attacks = new Map<string, number[]>();
      const pulses = notes.filter((_, i) => i % pulse === 0);
      for (let i = 1; i < tracks; i++) {
        const synth = synths[Math.floor((i - 1) / 16)];
        const { id } = await invoke<{ id: string }>(synth, 'createTrack', [{
          name: 'Synth ' + i, role: 'lead', meta: { presetId: 'lead-bright-square' },
        }]);
        attacks.set(id, []);
        // Match the dense #681 workload by cycling through 12 pitch offsets.
        const clip = tracks === 2 ? pulses : pulses.flatMap(({ startBeat }) =>
          Array.from({ length: 16 }, (_, k) => ({
            pitch: 48 + i % 12 + k * 2, velocity: 90, startBeat, durationBeats: 0.6,
          })));
        await invoke(synth, 'writeMidiClip', [id, { notes: clip }]);
      }

      await api.engine.start();
      const ctx = win.captureContext;
      const url = URL.createObjectURL(new Blob([recorder], { type: 'text/javascript' }));
      try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
      const taps = new Map<string, AudioWorkletNode>();
      // `currentTime` read on the main thread stands still in Firefox while that thread is blocked. The audio thread
      // does not: its blocks queue up here and arrive when the stall is over.
      const blocks: [number, number][] = [];
      const clock = new AudioWorkletNode(ctx, 'capture-timing', { processorOptions: { impulse: false, clock: true } });
      clock.port.onmessage = ev => blocks.push(ev.data);
      clock.connect(ctx.destination);
      const clicks: number[] = [];
      Object.assign(window, {
        __SAS_TEST_TRACK_METER__(id: string, bus: GainNode) {
          if (bus.context !== ctx) throw Error('Unexpected audio context');
          if (!taps.has(id)) {
            const node = new AudioWorkletNode(ctx, 'capture-timing', { processorOptions: { impulse: id === click } });
            const frames = id === click ? clicks : attacks.get(id);
            if (!frames) throw Error('Unexpected track');
            node.port.onmessage = ev => frames.push(ev.data);
            node.connect(bus);
            taps.set(id, node);
          }
          return taps.get(id);
        },
      });
      const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
      const frame = () => Math.round(ctx.currentTime * ctx.sampleRate);
      const metronome: number[] = [];
      const Worklet = window.AudioWorkletNode;
      if (odd) {
        // Tee the real click voice into an independent capture node before mixing.
        window.AudioWorkletNode = class extends Worklet {
          constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
            super(context, name, options);
            if (options?.processorOptions?.synth?.id === 'transport-click') {
              const tap = new Worklet(context, 'capture-timing', { processorOptions: { impulse: false } });
              tap.port.onmessage = ev => metronome.push(ev.data);
              this.connect(tap).connect(ctx.destination);
            }
          }
        };
      }
      win.__SAS_BROWSER_AUDIO__.setMetronomeEnabled(odd);
      win.__SAS_BROWSER_AUDIO__.setMuted(false);
      win.__SAS_BROWSER_AUDIO__.setTempo(bpm);
      // Observe the host's requested launch independently of the PCM tap.
      // An equally late start on both tracks must fail even if all deltas line up.
      const launches: number[] = [];
      const post = MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage = new Proxy(post, {
        apply(target, port, args) {
          if (args[0]?.type === 'launch') launches.push(args[0].frame);
          return Reflect.apply(target, port, args);
        },
      });
      try {
        if (!(await api.engine.play()).success) throw Error('Transport failed to start');
      } finally {
        MessagePort.prototype.postMessage = post;
        window.AudioWorkletNode = Worklet;
      }
      const stalls = [];
      let audioMs: number, wallMs: number;
      const deadline = performance.now() + 12000 + beats * 500;
      try {
        while (!clicks.length && performance.now() < deadline) await sleep(10);
        if (!clicks.length) throw Error('Missing first impulse');
        const untilBeat = async (beat: number) => {
          const target = clicks[0] + ctx.sampleRate * 60 * beat / bpm;
          while (frame() < target) {
            if (performance.now() > deadline) throw Error('Audio clock stopped');
            await sleep(5);
          }
        };
        // Measure ten beats (~4.88 s) or more, excluding startup and teardown.
        await untilBeat(0.1);
        const from = frame();
        const wallStart = performance.now();
        // Cross a loop boundary in each stall, well beyond the old 100 ms lookahead.
        for (let cycle = 0; cycle + 10 <= beats; cycle += 64) {
          for (const [beat, ms] of [[3.7, 250], [7.1, 1000]]) {
            await untilBeat(cycle + beat);
            const from = Date.now();
            const start = performance.now();
            while (performance.now() - start < ms) { /* deliberately block the UI event loop */ }
            stalls.push({ from, to: Date.now(), elapsed: performance.now() - start });
          }
        }
        await untilBeat(beats + 0.1);
        wallMs = performance.now() - wallStart;
        audioMs = (frame() - from) * 1000 / ctx.sampleRate;
      } finally {
        await api.engine.stop();
      }
      const stopped = frame();
      // Leave the recorder running long enough to catch at least one stale event on each track.
      await sleep(600);
      const rendered = stalls.map(({ from, to, elapsed }) => {
        const during = blocks.filter(([at]) => at >= from && at <= to).map(([, at]) => at);
        return { first: Math.min(...during), last: Math.max(...during), elapsed };
      });
      return { rate: ctx.sampleRate, clicks, attacks: [...attacks.values()], metronome, launches,
        stalls: rendered, stopped, observedUntil: frame(), audioMs, wallMs };
    }, { recorder, bpm, beats, meter, steps, pulse, tracks });
    expect(result.rate).toBe(rate);
    const epoch = result.clicks[0];
    expect.soft(result.launches).toEqual(Array(tracks + Number(meter !== '4/4')).fill(epoch));
    // Exact event offsets alone can still pass if rendering runs slower than real time.
    const speed = result.audioMs / result.wallMs;
    const timing = `${rate} Hz, ${tracks} tracks, ${result.audioMs.toFixed(1)} ms audio / ` +
      `${result.wallMs.toFixed(1)} ms wall time (${(speed * 100).toFixed(2)}%)`;
    console.log(timing);
    expect.soft(Math.abs(speed - 1), timing).toBeLessThanOrEqual(0.01);
    for (const [i, stall] of result.stalls.entries()) {
      expect(stall.elapsed).toBeGreaterThanOrEqual(i % 2 === 0 ? 250 : 1000);
      expect(stall.last - stall.first).toBeGreaterThan(rate * (i % 2 === 0 ? 0.18 : 0.80));
      expect(result.clicks.some(f => f > stall.first && f < stall.last)).toBe(true);
    }
    // Absolute score positions calculated independently, with one final
    // rounding per event. Repeatedly adding a rounded beat would drift.
    const expected = Array.from({ length: beats * 4 + 1 }, (_, i) => Math.round(i * rate * 15 / bpm));
    expect.soft(result.clicks.map(f => f - epoch)).toEqual(expected);
    // The synth envelope starts at zero and its first nonzero sample is one frame later.
    const pulses = expected.filter((_, i) => i % pulse === 0).map(f => f + 1);
    expect(result.attacks).toHaveLength(tracks - 1);
    for (const [i, frames] of result.attacks.entries()) {
      expect(frames.map(f => f - epoch), `Synth ${i + 1} attack frames`).toEqual(pulses);
    }
    expect(result.metronome.map(f => f - epoch)).toEqual(meter === '4/4' ? [] : pulses);
    expect(result.observedUntil - result.stopped).toBeGreaterThan(rate / 2);
    await errors.assertClean();
  });
}
