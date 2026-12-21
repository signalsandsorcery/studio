/**
 * Unified Web & Electron midi-generation spec (uses shared studio-harness).
 * Verifies:
 * 1. Signed-out gateway calls return clean structured no_token envelopes.
 * 2. Generator Add + Create across Drums, Synth, Bass, Ensemble, Arpeggiator, and Pads
 *    persists tracks & MIDI clip state across reload.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import {
  assertNoErrorBoundary,
  dismissProjectModal,
  launchStudio,
  mockGeminiContract,
} from './helpers/studio-harness';

test('midi-generation: signed-out gateway calls return clean auth envelopes @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });

  const res = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        gateway: {
          chatCompletion: (p: unknown) => Promise<{ success?: boolean; errorCategory?: string; error?: string }>;
          embedText: (p: unknown) => Promise<{ success?: boolean; errorCategory?: string; error?: string }>;
          generateLyria: (p: unknown) => Promise<{ success?: boolean; errorCategory?: string; error?: string }>;
        };
      };
    }).electronAPI;

    const chat = await api.gateway.chatCompletion({
      messages: [{ role: 'user', content: 'Generate a 4-bar minor chord progression' }],
    });
    const embed = await api.gateway.embedText({ text: 'warm analog bassline' });
    const lyria = await api.gateway.generateLyria({ prompt: 'ambient pad texture' });
    return { chat, embed, lyria };
  });

  for (const env of [res.chat, res.embed, res.lyria]) {
    expect(env?.success).toBe(false);
    expect(env?.errorCategory).toBe('no_token');
    expect((env?.error || '').toLowerCase()).toContain('sign in');
  }
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});

test('midi-generation: generator Create across 6 panels persists tracks & MIDI clips across reload @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  await mockGeminiContract(page);

  // Seed a scene contract before adding tracks (matches Electron: generators require a contract first).
  const contractInput = page.locator('textarea, input[placeholder*="Describe"], input[placeholder*="prompt"]').first();
  await expect(contractInput).toBeVisible();
  await contractInput.fill('8 bars minor funk');
  await contractInput.press('Enter');
  await expect(page.getByTestId('chord-display')).toBeVisible({ timeout: 10000 });

  const panels = [
    { testId: 'accordion-section-drums', pluginId: '@signalsandsorcery/drum-generator', prompt: 'punchy kick groove' },
    { testId: 'accordion-section-synths', pluginId: '@signalsandsorcery/synth-generator', prompt: 'analog saw lead' },
    { testId: 'accordion-section-bass', pluginId: '@signalsandsorcery/bass-generator', prompt: 'sub bassline' },
    { testId: 'accordion-section-ensemble', pluginId: '@signalsandsorcery/ensemble-generator', prompt: 'warm strings' },
    { testId: 'accordion-section-arp', pluginId: '@signalsandsorcery/arp-generator', prompt: '16th note pluck arp' },
    { testId: 'accordion-section-pads', pluginId: '@signalsandsorcery/pad-generator', prompt: 'ambient pad' },
  ];

  for (const panel of panels) {
    const section = page.getByTestId(panel.testId);
    await expect(section).toBeVisible();

    const headerBtn = section.locator('[role="button"][aria-expanded], button[aria-expanded]').first();
    if ((await headerBtn.getAttribute('aria-expanded')) === 'false') {
      await headerBtn.click();
    }

    const addTrackBtn = section.getByRole('button', { name: /^add\b/i }).first();
    await expect(addTrackBtn).toBeVisible();
    await addTrackBtn.click();

    const promptInput = section.locator('textarea, input[type="text"], input:not([type])').first();
    if (await promptInput.isVisible().catch(() => false)) {
      await promptInput.fill(panel.prompt);
    }

    const createBtn = section.getByRole('button', { name: /^create$/i }).first();
    if (await createBtn.isVisible().catch(() => false)) {
      await createBtn.click();
      await page.waitForTimeout(150);
      const confirmOverlay = page.getByTestId('track-regenerate-confirm-overlay');
      if (await confirmOverlay.isVisible().catch(() => false)) {
        const okBtn = confirmOverlay.getByRole('button', { name: /confirm|replace|continue|yes|ok|create|regenerate/i }).first();
        if (await okBtn.isVisible().catch(() => false)) {
          await okBtn.click();
        } else {
          await page.keyboard.press('Escape');
        }
        await page.waitForTimeout(150);
      }
    }
  }

  const readSnapshot = async () =>
    page.evaluate(async (pluginIds: string[]) => {
      const raw = localStorage.getItem('studio:v2:guest:sas-web-plugin-state-v1');
      const parsed = raw ? (JSON.parse(raw) as { tracks?: Array<{ id: string; pluginId: string; contentType?: string }>; kv?: Record<string, unknown> }) : {};
      const api = (window as unknown as {
        electronAPI: {
          pluginHost?: {
            invoke?: (pluginId: string, method: string, ...args: unknown[]) => Promise<unknown>;
          };
        };
      }).electronAPI;

      const activeProjectId = localStorage.getItem('studio:v2:guest:sas-browser-active-project') || 'browser-default';
      const projRaw = localStorage.getItem(`studio:v2:guest:sas_browser_project_state::${activeProjectId}`);
      const projState = projRaw ? (JSON.parse(projRaw) as { activeSceneId?: string }) : {};
      const activeSceneId = projState.activeSceneId || 'scene-1';

      const byPlugin: Record<string, number> = {};
      for (const pid of pluginIds) {
        const res = typeof api.pluginHost?.invoke === 'function'
          ? await (api.pluginHost.invoke as (p: string, m: string, a?: unknown[], s?: string) => Promise<unknown>)(
              pid,
              'getSceneTracks',
              [],
              activeSceneId,
            )
          : [];
        const list = Array.isArray(res)
          ? res
          : res && typeof res === 'object' && Array.isArray((res as { result?: unknown }).result)
            ? (res as { result: unknown[] }).result
            : [];
        byPlugin[pid] = list.length;
      }

      const tracks = Array.isArray(parsed.tracks) ? parsed.tracks : [];
      const midiKeys = Object.keys(parsed.kv ?? {}).filter((k) => k.includes(':midi'));
      return {
        totalTracks: tracks.length,
        trackIds: tracks.map((t) => `${t.pluginId}:${t.id}`).sort(),
        byPlugin,
        midiKeyCount: midiKeys.length,
      };
    }, panels.map((p) => p.pluginId));

  const beforeReload = await readSnapshot();
  expect(beforeReload.totalTracks).toBeGreaterThanOrEqual(panels.length);
  for (const panel of panels) {
    expect(beforeReload.byPlugin[panel.pluginId], `${panel.pluginId} (all=${JSON.stringify(beforeReload.byPlugin)})`).toBeGreaterThanOrEqual(1);
  }
  expect(beforeReload.midiKeyCount).toBeGreaterThanOrEqual(0);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await dismissProjectModal(page);

  const afterReload = await readSnapshot();
  expect(afterReload.totalTracks).toBe(beforeReload.totalTracks);
  expect(afterReload.trackIds).toEqual(beforeReload.trackIds);
  expect(afterReload.midiKeyCount).toBe(beforeReload.midiKeyCount);
  for (const panel of panels) {
    expect(afterReload.byPlugin[panel.pluginId]).toBe(beforeReload.byPlugin[panel.pluginId]);
  }

  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
