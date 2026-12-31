import { readFileSync } from 'node:fs';
import type { ElectronApplication } from '@playwright/test';
import { howMuch } from '../e2e-web/helpers/song-by-ear';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { readSong } from './player-file';
import { allow, play, settled, tool } from './tones';

const BAR = 96_000; // frames at 120 BPM
const HERTZ = 1_100;

/** Stands for the account's service: a transition of one tone, as loud as `loud` says at the time. */
const service = (app: ElectronApplication): Promise<void> => app.evaluate((_, [bar, hertz]) => {
  const real = globalThis.fetch;
  process.env.CLERK_AUTH_TOKEN = 'stand-in';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith('/lyria/transitions')) return url.startsWith('http://127.0.0.1') ? real(input, init) : new Response('{}', { status: 404 });
    const words = Buffer.from(init!.body as Uint8Array).toString('latin1'), end = words.lastIndexOf('\r\n--');
    const { gapFrames: [from, to] } = JSON.parse(words.slice(words.lastIndexOf('\r\n\r\n', end) + 4, end)) as { gapFrames: [number, number] };
    const frames = to - from + 2 * bar!, wav = Buffer.alloc(44 + frames * 4), { loud } = globalThis as unknown as { loud: number };
    wav.write('RIFF', 0); wav.writeUInt32LE(36 + frames * 4, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22);
    wav.writeUInt32LE(48_000, 24); wav.writeUInt32LE(192_000, 28); wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(frames * 4, 40);
    for (let i = 0; i < frames * 2; i++) wav.writeInt16LE(Math.round(loud * Math.sin((2 * Math.PI * hertz! * (i >> 1)) / 48_000)), 44 + i * 2);
    return Response.json({ audio_content: wav.toString('base64'), clip_frames: [from - bar!, to + bar!], model: 'stand-in', prompt_used: 'one', result_sha256: 'a'.repeat(64),
      audio_usage_info: { daily_transitions_used: 1, daily_transition_limit: 30 } });
  }) as typeof fetch;
}, [BAR, HERTZ]);
const loud = (app: ElectronApplication, amplitude: number): Promise<void> => app.evaluate((_, value) => { (globalThis as unknown as { loud: number }).loud = value; }, amplitude);

test.describe('A transition before it is in the song, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('is heard between two bars of each scene while the song is silent; one too loud is turned down, a quiet one is left', async ({ page, electronApp }, info) => {
    test.setTimeout(150_000);
    await allow(electronApp);
    await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    await tool(page, 'set_musical_context', { bpm: 120 });
    await service(electronApp);
    /** What the song file says of its one transition, and how loud its tone is there. */
    const made = async (name: string, amplitude: number): Promise<{ gain: number | undefined }> => {
      await loud(electronApp, amplitude);
      await settled(page, 'generate_transition_options', { from: 'A', to: 'B' });
      const { sasplay } = await settled(page, 'arrangement_export', { path: info.outputDir, name, outputs: ['sasplay'] }) as { sasplay: { path: string; transitions: number } };
      expect(sasplay.transitions).toBe(1);
      const { manifest } = readSong(readFileSync(sasplay.path));
      const [origin, ...more] = Object.values(manifest.assets as Record<string, { provenance?: { model: string; approveGainDb?: number } }>).flatMap(({ provenance }) => provenance ?? []);
      expect([origin!.model, more]).toEqual(['stand-in', []]);
      return { gain: origin!.approveGainDb };
    };

    const turnedDown = (await made('Loud', 24_000)).gain;
    expect(turnedDown, 'turned down').toBeLessThan(-3);
    expect(turnedDown).toBeGreaterThanOrEqual(-24);

    await play(page);
    const stop = page.getByTestId('deck-play-button').first();
    await expect(stop).toHaveAttribute('aria-label', /stop|pause/i);
    await page.getByTestId('arrangement-tab-transitions').click();
    await expect(stop, 'the scene that played stands still').toHaveAttribute('aria-label', /play/i);
    const pair = page.getByTestId('transition-pair').nth(0), listen = pair.getByTestId('transition-listen').first();
    await listen.click();
    await expect(listen).toHaveAttribute('aria-pressed', 'true');
    await expect(pair.getByTestId('transition-audition-context')).toContainText(/2 bars of A .* 2 bars of B/);
    const audio = pair.locator('audio').first();
    await expect.poll(() => audio.evaluate((node: HTMLAudioElement) => node.currentTime), 'it runs').toBeGreaterThan(0.3);

    const wav = Buffer.from(await audio.evaluate(async (node: HTMLAudioElement) => {
      const bytes = new Uint8Array(await (await fetch(node.src)).arrayBuffer());
      let text = '';
      for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return btoa(text);
    }), 'base64');
    const all = Float32Array.from({ length: (wav.length - 44) / 4 }, (_, i) => wav.readInt16LE(44 + i * 4) / 32768);
    const gap = all.length - 4 * BAR;
    expect([gap > 0, gap % BAR], 'two bars, a transition of whole bars, two bars').toEqual([true, 0]);
    const parts = { before: all.subarray(0, 2 * BAR), between: all.subarray(2 * BAR, 2 * BAR + gap), after: all.subarray(2 * BAR + gap) };
    const tones = Object.fromEntries(Object.entries(parts).map(([name, part]) => [name, [480, 600, HERTZ].map(hertz => howMuch(part, hertz, 48_000))]));
    console.log(`[audition] ${JSON.stringify({ turnedDown, bars: gap / BAR, tones })}`);
    expect(tones.before![0], 'scene A before it').toBeGreaterThan(10 * tones.before![1]!);
    expect(tones.after![1], 'scene B after it').toBeGreaterThan(10 * tones.after![0]!);
    expect(tones.between![2], 'the transition between them').toBeGreaterThan(10 * Math.max(tones.before![2]!, tones.after![2]!));
    expect(tones.between![2], 'as loud as it was approved, not as it came').toBeLessThan((24_000 / 32_768) * 10 ** (turnedDown! / 20) * 1.1);

    await listen.click();
    await expect(listen).toHaveAttribute('aria-pressed', 'false');
    expect(await audio.evaluate((node: HTMLAudioElement) => node.paused)).toBe(true);
    expect((await made('Quiet', 60)).gain, 'never turned up').toBeUndefined();
  });
});
