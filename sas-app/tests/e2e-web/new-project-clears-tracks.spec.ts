import { test, expect } from '@playwright/test';

const WEB_LAB_URL = process.env.WEB_LAB_URL || 'https://signalsandsorceryapi.com/studio/';

/**
 * Regression test for Steve's bug report:
 * "When i create a new project in Studio web the tracks do not clear"
 *
 * Seeds tracks + MIDI clips into studio:v2:guest:sas-web-plugin-state-v1, reloads,
 * creates a new project via window.electronAPI.binding.newProject(),
 * and asserts that studio:v2:guest:sas-web-plugin-state-v1 tracks & kv are completely cleared.
 */
test('new-project-clears-tracks: creating a new project clears previous project tracks & MIDI clips @web', async ({ page }) => {
  await page.goto(WEB_LAB_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => Boolean((window as unknown as { electronAPI?: { binding?: { newProject?: unknown } } }).electronAPI?.binding?.newProject),
    { timeout: 15000 },
  );

  // Seed existing tracks + MIDI clip into the real plugin state persistence key
  await page.evaluate(() => {
    localStorage.setItem(
      'studio:v2:guest:sas-web-plugin-state-v1',
      JSON.stringify({
        tracks: [
          {
            id: 'old-kick',
            pluginId: 'drum-machine',
            sceneId: 'default',
            name: 'Old Kick',
            role: 'kick',
            volume: 0.8,
            pan: 0,
            muted: false,
            soloed: false,
          },
        ],
        kv: {
          'drum-machine::default::track:old-kick:midi': [
            { pitch: 36, velocity: 110, startBeat: 0, durationBeats: 0.25 },
          ],
        },
        settings: {},
      }),
    );
  });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => Boolean((window as unknown as { electronAPI?: { binding?: { newProject?: unknown } } }).electronAPI?.binding?.newProject),
    { timeout: 15000 },
  );

  const res = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        binding: {
          newProject: (payload?: Record<string, unknown>) => Promise<{ success: boolean; projectId?: string }>;
        };
      };
    }).electronAPI;

    const beforeRaw = localStorage.getItem('studio:v2:guest:sas-web-plugin-state-v1');
    const before = beforeRaw ? JSON.parse(beforeRaw) : { tracks: [], kv: {} };
    const created = await api.binding.newProject({ name: 'Fresh Test Project' });
    const afterRaw = localStorage.getItem('studio:v2:guest:sas-web-plugin-state-v1');
    const after = afterRaw ? JSON.parse(afterRaw) : { tracks: [], kv: {} };
    return {
      beforeTracks: before.tracks?.length ?? 0,
      beforeKv: Object.keys(before.kv ?? {}).length,
      createdSuccess: created?.success ?? false,
      afterTracks: after.tracks?.length ?? 0,
      afterKv: Object.keys(after.kv ?? {}).length,
    };
  });

  expect(res.beforeTracks).toBe(1);
  expect(res.beforeKv).toBe(1);
  expect(res.createdSuccess).toBe(true);
  expect(res.afterTracks).toBe(0);
  expect(res.afterKv).toBe(0);
});
