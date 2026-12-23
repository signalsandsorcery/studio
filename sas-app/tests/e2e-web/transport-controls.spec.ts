import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';

test('Grimoire honors clip bounds, mute, tempo, seek, pause and stop on rendered frames @web', async ({ page, webLabUrl }) => {
  test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
  await page.addInitScript(() => {
    window.AudioContext = class extends AudioContext {
      constructor(options?: AudioContextOptions) {
        super({ ...options, sampleRate: 48000 });
        Object.assign(window, { captureContext: this });
      }
    };
  });
  const errors = await launchStudio(page, { url: webLabUrl, e2eTestMode: true, dismissModal: false });
  await page.waitForFunction(() => !!(window as unknown as { electronAPI?: { binding?: unknown } }).electronAPI?.binding);
  const result = await page.evaluate(async () => {
    type Launch = { frame: number; beat: number };
    type Command = Promise<{ success: boolean }>;
    const win = window as unknown as {
      electronAPI: {
        binding: { newProject(data: { name: string }): Command };
        pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[]): Promise<T> };
        engine: {
          start(): Promise<string>; play(): Command; pause(): Command; stop(): Command;
          setTempo(bpm: number): Command; seek(beat: number): Command;
        };
        trackControl: { setMute(id: string, muted: boolean): Command };
      };
      captureContext: AudioContext;
      __SAS_BROWSER_AUDIO__: {
        setMetronomeEnabled(enabled: boolean): void;
        getState(): { playing: boolean; positionBeats: number; bpm: number };
      };
    };
    const { engine, binding, pluginHost, trackControl } = win.electronAPI;
    const audio = win.__SAS_BROWSER_AUDIO__;
    const check = async (cmd: Command) => {
      if (!(await cmd).success) throw Error('Transport command failed');
    };
    await check(binding.newProject({ name: 'Transport controls' }));
    const synth = '@signalsandsorcery/synth-generator';
    const { id } = await pluginHost.invoke<{ id: string }>(synth, 'createTrack', [{
      name: 'Pulse', role: 'lead', meta: { presetId: 'lead-bright-square' },
    }]);
    // Two bars at the original 120 BPM. The second bar is entirely silent.
    await pluginHost.invoke(synth, 'writeMidiClip', [id, {
      startTime: 0, endTime: 4, tempo: 120,
      notes: [0, 1, 2, 3].map(startBeat => ({ startBeat, pitch: 60, durationBeats: 0.02, velocity: 110 })),
    }]);
    await engine.start();
    audio.setMetronomeEnabled(false);
    await check(engine.setTempo(180));
    const ctx = win.captureContext;
    const recorder = `
      class Attacks extends AudioWorkletProcessor {
        last = -Infinity;
        process(inputs) {
          const pcm = inputs[0][0];
          if (pcm) for (let i = 0; i < pcm.length; i++) {
            if (Math.abs(pcm[i]) < 1e-9) continue;
            const at = currentFrame + i;
            if (at - this.last > 32) this.port.postMessage(at);
            this.last = at;
          }
          return true;
        }
      }
      registerProcessor('control-attacks', Attacks);
    `;
    const url = URL.createObjectURL(new Blob([recorder], { type: 'text/javascript' }));
    try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
    const attacks: number[] = [];
    const tap = new AudioWorkletNode(ctx, 'control-attacks');
    tap.port.onmessage = event => attacks.push(event.data);
    Object.assign(window, {
      __SAS_TEST_TRACK_METER__(track: string, bus: GainNode) {
        if (track !== id || bus.context !== ctx) throw Error('Unexpected voice');
        tap.connect(bus);
        return tap;
      },
    });
    const launches: Launch[] = [];
    const post = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = new Proxy(post, {
      apply(target, port, args) {
        const msg = args[0];
        if (msg?.type === 'launch') launches.push({ frame: msg.frame, beat: msg.beat });
        return Reflect.apply(target, port, args);
      },
    });
    const frame = () => Math.round(ctx.currentTime * ctx.sampleRate);
    const deadline = performance.now() + 20000;
    const until = async (predicate: () => boolean) => {
      while (!predicate()) {
        if (performance.now() > deadline) throw Error('Timed out waiting for transport');
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    };
    const untilFrame = (target: number) => until(() => frame() >= target);
    try {
      await check(engine.play());
      await until(() => launches.length > 0);
      const start = launches[0].frame;
      await untilFrame(start + 8.25 * 16000);
      await check(trackControl.setMute(id, true));
      await untilFrame(start + 9.7 * 16000);
      await check(trackControl.setMute(id, false));
      await untilFrame(start + 10.6 * 16000);
      await check(engine.setTempo(120));
      await until(() => launches.length >= 2);
      const change = launches[1];
      await untilFrame(change.frame + 24000);
      await check(engine.seek(1.5));
      await until(() => launches.length >= 3);
      const seek = launches[2];
      await untilFrame(seek.frame + 24000);
      await check(engine.pause());
      const paused = audio.getState();
      await untilFrame(frame() + 30000);
      const held = audio.getState();
      await check(engine.play());
      await until(() => launches.length >= 4);
      await untilFrame(launches[3].frame + 24000);
      await check(engine.stop());
      const stopped = audio.getState();
      await check(engine.play());
      await until(() => launches.length >= 5);
      await untilFrame(launches[4].frame + 12000);
      await check(engine.stop());
      await untilFrame(frame() + 30000);
      return { launches, attacks, paused, held, stopped, rate: ctx.sampleRate };
    } finally {
      MessagePort.prototype.postMessage = post;
      await engine.stop();
      tap.disconnect();
    }
  });
  expect(result.rate).toBe(48000);
  expect(result.launches).toHaveLength(5);
  const [start, change, seek, resume, restart] = result.launches;
  expect(start.beat).toBe(0);
  expect(change.beat).toBeCloseTo((change.frame - start.frame) / 16000, 9);
  expect(seek.beat).toBe(1.5);
  expect(result.paused).toMatchObject({ playing: false, bpm: 120 });
  expect(result.paused.positionBeats).toBeGreaterThanOrEqual(2.5);
  expect(result.paused.positionBeats).toBeLessThan(3);
  expect(result.held.positionBeats).toBe(result.paused.positionBeats);
  expect(resume.beat).toBe(result.paused.positionBeats);
  expect(result.stopped).toMatchObject({ playing: false, positionBeats: 0 });
  expect(restart.beat).toBe(0);
  // The synth's envelope starts at zero. First nonzero PCM is one frame later.
  // Beats 4–7 are rests and beat 9 was muted. No extra attacks while paused or stopped.
  expect(result.attacks).toEqual([
    ...[0, 1, 2, 3, 8, 10].map(beat => start.frame + beat * 16000),
    change.frame + Math.round((11 - change.beat) * 24000),
    seek.frame + 12000,
    resume.frame + Math.round((3 - resume.beat) * 24000),
    restart.frame,
  ].map(frame => frame + 1));
  await errors.assertClean();
});
