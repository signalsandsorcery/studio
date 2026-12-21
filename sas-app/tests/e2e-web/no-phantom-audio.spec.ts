import { test, expect } from '@playwright/test';

const WEB_LAB_URL = process.env.WEB_LAB_URL || 'https://signalsandsorceryapi.com/studio/';

/**
 * Regression test for Steve's bug report:
 * "In studio web, I create a new project, generate a contract and press play.
 *  The same stupid beat plays everytime. Dude, there are no tracks ... nothing should sound."
 *
 * Root cause: browserAudioEngine.ts had a phantom fallback groove (kick/snare/hat)
 * when un-generated tracks existed without stored MIDI clips, plus a phantom
 * chord-pad synth when a contract existed without generated instrument clips.
 */
test('no-phantom-audio: pressing Play with empty/un-generated tracks and contract plays ZERO audio @web', async ({ page }) => {
  await page.addInitScript(() => {
    const win = window as unknown as Record<string, unknown>;
    win.__SAS_AUDIO_STARTED__ = { oscs: 0, buffers: 0 };
    const counts = win.__SAS_AUDIO_STARTED__ as { oscs: number; buffers: number };

    const wrapStart = (proto: { start?: (...args: unknown[]) => unknown } | undefined, key: 'oscs' | 'buffers') => {
      if (!proto || typeof proto.start !== 'function') return;
      const orig = proto.start;
      proto.start = function patchedStart(this: unknown, ...args: unknown[]) {
        counts[key] += 1;
        return orig.apply(this, args);
      };
    };

    wrapStart(OscillatorNode?.prototype, 'oscs');
    wrapStart(AudioBufferSourceNode?.prototype, 'buffers');
  });

  await page.goto(WEB_LAB_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean((window as unknown as Record<string, unknown>).__SAS_BROWSER_AUDIO__), {
    timeout: 15000,
  });

  // Reproduce Steve's exact state: empty default drum tracks (NO stored MIDI clips)
  // + generated contract chord progression + metronome OFF.
  const result = await page.evaluate(async () => {
    const win = window as unknown as Record<string, unknown>;
    const audio = win.__SAS_BROWSER_AUDIO__ as {
      setMetronomeEnabled: (enabled: boolean) => void;
      setChordProgression: (chords: string[]) => void;
      syncTracks: (tracks: Array<{ id: string; pluginId: string; role: string }>) => void;
      play: () => Promise<{ success: boolean }>;
      stop: () => void;
    };
    const counts = win.__SAS_AUDIO_STARTED__ as { oscs: number; buffers: number };
    counts.oscs = 0;
    counts.buffers = 0;

    audio.setMetronomeEnabled(false);
    audio.setChordProgression(['Am7', 'Dm7', 'E7#9', 'Dm7']);
    audio.syncTracks([
      { id: 'empty-kick', pluginId: 'drum-machine', role: 'kick' },
      { id: 'empty-snare', pluginId: 'drum-machine', role: 'snare' },
      { id: 'empty-hats', pluginId: 'drum-machine', role: 'hats' },
    ]);

    await audio.play();
    await new Promise((r) => setTimeout(r, 800));
    audio.stop();

    return { oscs: counts.oscs, buffers: counts.buffers };
  });

  expect(result.oscs).toBe(0);
  expect(result.buffers).toBe(0);
});
