/** The arrangement's line stands where the song is heard: on an output that is a quarter of a second behind the page's clock, as wireless headphones are. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { apiReady } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { startArrangement } from './helpers/studio-harness';
import { onlyOnDesktop } from './helpers/web-surface';

onlyOnDesktop('The timeline', 'line-with-sound.spec.ts');

test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
const BASS = '@signalsandsorcery/bass-generator';
/** The output's own delay, on top of what the browser has here. */
const LATE = 0.25;
/** A short note on every second beat, 120 beats a minute: a second apart, so half a beat too early is not the next one. */
const EVERY = 2;
type Lab = { electronAPI: {
  pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], scene?: string): Promise<T> };
  projectBinding: { getCurrentProject(): Promise<{ project: { activeSceneId: string } }>; createScene(name: string): Promise<{ sceneId: string }> };
} };
/** When each note began at the speaker, and where the line was on every frame: in the page's own milliseconds. */
type Seen = { notes: number[]; line: [at: number, x: number][] };

/** Everything the page plays goes through a wire that is late, and the browser says so, as it does for a real output. */
async function lateOutput(page: Page): Promise<void> {
  await page.addInitScript((late) => {
    const seen: Seen = { notes: [], line: [] };
    Object.assign(window, { seen });
    const { get } = Object.getOwnPropertyDescriptor(AudioContext.prototype, 'outputLatency')!;
    Object.defineProperty(AudioContext.prototype, 'outputLatency', { configurable: true, get(this: AudioContext) { return (get!.call(this) as number) + late; } });
    // A note begins when there is sound after a tenth of a second without any.
    const ear = URL.createObjectURL(new Blob([`registerProcessor('test-ear', class extends AudioWorkletProcessor {
      quiet = 1;
      process([input]) {
        const left = input[0];
        for (let i = 0; i < 128; i += 1) {
          if (!left || Math.abs(left[i]) < 0.003) { this.quiet += 1 / sampleRate; continue; }
          if (this.quiet > 0.1) this.port.postMessage(currentTime + i / sampleRate);
          this.quiet = 0;
        }
        return true;
      }
    });`], { type: 'text/javascript' }));
    const connect = AudioNode.prototype.connect;
    const wireUp = connect as (this: AudioNode, to: AudioNode) => AudioNode;
    const wires = new Map<BaseAudioContext, DelayNode>();
    AudioNode.prototype.connect = function (this: AudioNode, to: AudioNode & AudioParam, ...rest: number[]) {
      const { context } = this;
      if (!(to instanceof AudioDestinationNode && context instanceof AudioContext)) return connect.call(this, to, ...rest);
      let wire = wires.get(context);
      if (!wire) {
        wire = new DelayNode(context, { delayTime: late, maxDelayTime: 1 });
        wires.set(context, wire);
        wireUp.call(wire, to);
        const heard = wire;
        void context.audioWorklet.addModule(ear).then(() => {
          const node = new AudioWorkletNode(context, 'test-ear', { numberOfOutputs: 0 });
          node.port.onmessage = ({ data }: MessageEvent<number>) => {
            const now = context.getOutputTimestamp();
            seen.notes.push(now.performanceTime! + (data - now.contextTime!) * 1000);
          };
          wireUp.call(heard, node);
        });
      }
      wireUp.call(this, wire);
      return to;
    } as typeof connect;
    const look = (): void => {
      const line = document.querySelector('[data-sas-part="playhead"]');
      if (line) seen.line.push([performance.now(), line.getBoundingClientRect().left]);
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }, LATE);
}

test('line-where-heard: with a late output the line reaches a note when it is heard, from the first one on @web', async ({ page }) => {
  test.setTimeout(90_000);
  await lateOutput(page);
  await page.reload();
  await apiReady(page);
  await openNewProject(page, 'Late');
  await page.evaluate(async ([bass, every]) => {
    const { pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    const first = (await projectBinding.getCurrentProject()).project.activeSceneId;
    for (const scene of [first, (await projectBinding.createScene('Second')).sceneId]) {
      const { id } = await pluginHost.invoke<{ id: string }>(bass, 'createTrack', [{ name: 'Clicks' }], scene);
      const notes = Array.from({ length: 16 / every }, (_, n) => ({ pitch: 60, velocity: 120, startBeat: n * every, durationBeats: 0.25 }));
      await pluginHost.invoke(bass, 'writeMidiClip', [id, { notes }], scene);
    }
  }, [BASS, EVERY] as const);
  await startArrangement(page);
  // The second scene begins at beat 16: that is what a beat is on the screen.
  const blocks = page.locator('[data-instance-id]');
  await expect(blocks).toHaveCount(2);
  const [begin, second] = await blocks.evaluateAll((all) => all.map((one) => one.getBoundingClientRect().left).sort((a, b) => a - b));
  const beat = (second! - begin!) / 16;
  expect(beat).toBeGreaterThan(2);
  await page.evaluate(() => { Object.assign((window as unknown as { seen: Seen }).seen, { notes: [], line: [] }); });
  await page.getByTestId('arrangement-play').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { seen: Seen }).seen.notes.length), { timeout: 30_000 }).toBeGreaterThanOrEqual(7);
  const { notes, line } = await page.evaluate(() => (window as unknown as { seen: Seen }).seen);
  /** The line's beat at a moment, between the two frames around it. */
  const at = (time: number): number => {
    const next = line.findIndex(([t]) => t >= time);
    const [[t0, x0], [t1, x1]] = [line[next - 1]!, line[next]!];
    return (x0 + (x1 - x0) * (time - t0) / (t1 - t0) - line[0]![1]) / beat;
  };
  // In milliseconds: how far the line is past the note that is heard. Before zero it is behind.
  const past = notes.slice(0, 6).map((time, n) => Math.round((at(time) - n * EVERY) * 500));
  console.log(`MEASURED the line past the note heard, ms: ${past.join(' ')}`);
  for (const ms of past) expect(Math.abs(ms), `the line past each note, in ms: ${past.join(' ')}`).toBeLessThan(50);
});
