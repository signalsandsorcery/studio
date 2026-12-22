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

  const readSnapshot = async () =>
    page.evaluate(async (pluginIds: string[]) => {
      type Track = { pluginId: string; id: string; sceneId: string };
      const { projectBinding, pluginHost } = (window as unknown as { electronAPI: {
        projectBinding: {
          getTracks(): Promise<{ tracks: Track[] }>;
          getCurrentProject(): Promise<{ project: { activeSceneId: string } }>;
        };
        pluginHost: { invoke<T>(pluginId: string, method: string, args: unknown[], scene: string): Promise<T> };
      } }).electronAPI;
      const { project } = await projectBinding.getCurrentProject();
      const byPlugin: Record<string, number> = {};
      for (const pid of pluginIds) {
        const list = await pluginHost.invoke<Track[]>(pid, 'getSceneTracks', [], project.activeSceneId);
        byPlugin[pid] = list.length;
      }
      const { tracks } = await projectBinding.getTracks();
      const clips = await Promise.all(tracks.map(async t => {
        const { notes } = await pluginHost.invoke<{ notes: unknown[] }>(t.pluginId, 'readMidiNotes', [t.id], t.sceneId);
        return { id: t.id, pluginId: t.pluginId, notes };
      }));
      clips.sort((a, b) => a.id.localeCompare(b.id));
      return { totalTracks: tracks.length, byPlugin, clips };
    }, panels.map((p) => p.pluginId));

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

    const promptInput = section.locator('textarea:visible,input[placeholder*="Describe"]:visible').first();
    await promptInput.fill(panel.prompt);
    const createBtn = section.getByRole('button', { name: /^(create|generate)$/i }).first();
    await expect(createBtn).toBeEnabled();
    await createBtn.click();
    const confirm = page.locator('[data-testid*=regenerate-confirm][data-testid$=overlay]').first();
    if (await confirm.waitFor({ timeout: 700 }).then(() => true).catch(() => false)) {
      await confirm.getByRole('button', { name: /confirm|replace|continue|yes|ok|create|regenerate/i }).first().click();
    }
    await expect.poll(async () => {
      const snapshot = await readSnapshot();
      const clips = snapshot.clips.filter(t => t.pluginId === panel.pluginId);
      return clips.length > 0 && clips.length === snapshot.byPlugin[panel.pluginId] &&
        clips.every(t => t.notes.length > 0);
    }, { timeout: 15000, message: panel.pluginId + ' must generate and save notes' }).toBe(true);
  }

  const beforeReload = await readSnapshot();
  expect(beforeReload.totalTracks).toBeGreaterThanOrEqual(panels.length);
  for (const panel of panels) {
    expect(beforeReload.byPlugin[panel.pluginId], `${panel.pluginId} (all=${JSON.stringify(beforeReload.byPlugin)})`).toBeGreaterThanOrEqual(1);
  }
  expect(beforeReload.clips.every(t => t.notes.length > 0)).toBe(true);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await dismissProjectModal(page);

  const afterReload = await readSnapshot();
  expect(afterReload.totalTracks).toBe(beforeReload.totalTracks);
  expect(afterReload.clips).toEqual(beforeReload.clips);
  for (const panel of panels) {
    expect(afterReload.byPlugin[panel.pluginId]).toBe(beforeReload.byPlugin[panel.pluginId]);
  }

  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
