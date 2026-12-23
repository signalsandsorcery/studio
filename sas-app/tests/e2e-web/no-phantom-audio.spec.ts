import { test, expect, type Page } from '@playwright/test';

const WEB_LAB_URL = process.env.WEB_LAB_URL || 'https://signalsandsorceryapi.com/studio/';

interface EmptyTrackSeed {
  id: string;
  pluginId: string;
  sceneId: string;
  name: string;
  role: string;
  volume: number;
  pan: number;
  muted: boolean;
  soloed: boolean;
}

async function assertEmptyTracksProduceZeroAudio(
  page: Page,
  emptyTracks: EmptyTrackSeed[],
): Promise<void> {
  const pageErrors: string[] = [];
  const consoleTypeErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleTypeErrors.push(msg.text());
    }
  });

  await page.addInitScript(() => {
    const win = window as unknown as Record<string, unknown>;
    win.__SAS_AUDIO_STARTED__ = { oscs: 0, buffers: 0 };
    const counts = win.__SAS_AUDIO_STARTED__ as { oscs: number; buffers: number };

    const wrapStart = (proto: { start?: (...args: never[]) => unknown } | undefined, key: 'oscs' | 'buffers') => {
      if (!proto || typeof proto.start !== 'function') return;
      const orig = proto.start;
      proto.start = function patchedStart(this: unknown, ...args: never[]) {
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

  await page.evaluate((tracks) => {
    localStorage.setItem(
      'studio:v2:guest:sas-web-plugin-state-v1',
      JSON.stringify({ tracks, kv: {}, settings: {} }),
    );
    localStorage.setItem('sas-studio-metronome-enabled', '0');
  }, emptyTracks);

  // WebKit reports a request that a reload cancels as a page error: let the first load's requests end.
  await page.waitForLoadState('networkidle');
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
  expect(pageErrors).toEqual([]);
  expect(consoleTypeErrors).toEqual([]);
}

/**
 * Regression test for Steve's bug report:
 * "In studio web, I create a new project, generate a contract and press play.
 *  The same stupid beat plays everytime. Dude, there are no tracks ... nothing should sound."
 */
test('no-phantom-audio: pressing Play with empty/un-generated drum tracks plays ZERO audio @web', async ({ page }) => {
  await assertEmptyTracksProduceZeroAudio(page, [
    { id: 'empty-kick', pluginId: 'drum-machine', sceneId: 'default', name: 'kick', role: 'kick', volume: 0.8, pan: 0, muted: false, soloed: false },
    { id: 'empty-snare', pluginId: 'drum-machine', sceneId: 'default', name: 'snare', role: 'snare', volume: 0.8, pan: 0, muted: false, soloed: false },
    { id: 'empty-hats', pluginId: 'drum-machine', sceneId: 'default', name: 'hats', role: 'hats', volume: 0.8, pan: 0, muted: false, soloed: false },
  ]);
});

test('no-phantom-audio: pressing Play with empty/un-generated synth, bass, and pad tracks plays ZERO audio @web', async ({ page }) => {
  await assertEmptyTracksProduceZeroAudio(page, [
    { id: 'empty-synth', pluginId: '@signalsandsorcery/synth-generator', sceneId: 'default', name: 'synth', role: 'lead', volume: 0.8, pan: 0, muted: false, soloed: false },
    { id: 'empty-bass', pluginId: '@signalsandsorcery/bass-generator', sceneId: 'default', name: 'bass', role: 'bass', volume: 0.8, pan: 0, muted: false, soloed: false },
    { id: 'empty-pad', pluginId: '@signalsandsorcery/pad-generator', sceneId: 'default', name: 'pad', role: 'pad', volume: 0.8, pan: 0, muted: false, soloed: false },
  ]);
});
