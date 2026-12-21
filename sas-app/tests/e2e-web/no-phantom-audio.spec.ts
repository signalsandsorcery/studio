import { test, expect } from '@playwright/test';

const WEB_LAB_URL = process.env.WEB_LAB_URL || 'https://signalsandsorceryapi.com/studio/';

/**
 * Regression test for Steve's bug report:
 * "In studio web, I create a new project, generate a contract and press play.
 *  The same stupid beat plays everytime. Dude, there are no tracks ... nothing should sound."
 *
 * Seeds empty default drum tracks (NO stored MIDI clips) into the real
 * sas-web-plugin-state-v1 localStorage key, reloads so BrowserPluginStateStore
 * attaches them to BrowserAudioEngine, plays for 800ms with metronome off,
 * and asserts ZERO oscillators and ZERO AudioBufferSourceNodes start.
 */
test('no-phantom-audio: pressing Play with empty/un-generated tracks plays ZERO audio @web', async ({ page }) => {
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

  // Seed empty default drum tracks (no stored MIDI clips) in the real persistence key.
  await page.evaluate(() => {
    const emptyTracks = [
      { id: 'empty-kick', pluginId: 'drum-machine', sceneId: 'default', name: 'kick', role: 'kick', volume: 0.8, pan: 0, muted: false, soloed: false },
      { id: 'empty-snare', pluginId: 'drum-machine', sceneId: 'default', name: 'snare', role: 'snare', volume: 0.8, pan: 0, muted: false, soloed: false },
      { id: 'empty-hats', pluginId: 'drum-machine', sceneId: 'default', name: 'hats', role: 'hats', volume: 0.8, pan: 0, muted: false, soloed: false },
    ];
    localStorage.setItem(
      'sas-web-plugin-state-v1',
      JSON.stringify({ tracks: emptyTracks, kv: {}, settings: {} }),
    );
    localStorage.setItem('sas-studio-metronome-enabled', '0');
  });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean((window as unknown as Record<string, unknown>).__SAS_BROWSER_AUDIO__), {
    timeout: 15000,
  });

  const result = await page.evaluate(async () => {
    const win = window as unknown as Record<string, unknown>;
    const audio = win.__SAS_BROWSER_AUDIO__ as {
      setMetronomeEnabled: (enabled: boolean) => void;
      play: () => Promise<{ success: boolean }>;
      stop: () => void;
      getState: () => { playing: boolean; bpm: number; positionBeats: number };
    };
    const counts = win.__SAS_AUDIO_STARTED__ as { oscs: number; buffers: number };
    counts.oscs = 0;
    counts.buffers = 0;

    audio.setMetronomeEnabled(false);
    await audio.play();
    await new Promise((r) => setTimeout(r, 800));
    const midState = audio.getState();
    audio.stop();

    return {
      oscs: counts.oscs,
      buffers: counts.buffers,
      wasPlaying: midState.playing,
    };
  });

  expect(result.wasPlaying).toBe(true);
  expect(result.oscs).toBe(0);
  expect(result.buffers).toBe(0);
});
