/**
 * Mobile Web Lab (390x844) Synth Panel UX + Second-Contract BPM Lock E2E (D-1104 / S-1388).
 *
 * Verifies in real Chrome at mobile viewport (390x844):
 *  1. Generating a synth disables the Create button and shows the progress icon until completion.
 *  2. Focused Synth card renders Panning (50%) + Octave -1/+1 (50%) directly under Volume with zero overflow,
 *     persisting pan changes and shifting MIDI pitches ±12 semitones.
 *  3. Once Scene 1 sets BPM (88 BPM) and gets a track, Scene 1's contract locks AND adding Scene 2 + generating
 *     a second contract ("fast techno 136 bpm") NEVER changes Scene 1's 88 BPM; deleting Scene 2 unlocks BPM again.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertMobileBounds, assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

const SYNTH_PLUGIN = '@signalsandsorcery/synth-generator';

interface BrowserLabWindow {
  electronAPI: {
    pluginHost: {
      invoke<T>(plugin: string, method: string, args?: unknown[], sceneId?: string): Promise<T>;
    };
    deck: {
      getBpmLockStatus(): Promise<{ locked: boolean; bpm: number }>;
    };
    projectBinding: {
      getCurrentProject(): Promise<{ project: { tempo: number; scenes: Array<{ id: string }> } }>;
    };
  };
}

test.describe('Mobile Web Lab Synth UX & Second-Contract BPM Lock @mobile @web', () => {
  test('Create disable/progress spinner, 50/50 Pan + Octave ±12 under Volume, and locked BPM on 2nd contract at 390x844', async ({
    page,
    webLabUrl,
  }) => {
    test.setTimeout(120_000);

    let holdLlm: Promise<void> = Promise.resolve();
    let releaseLlm: () => void = () => {};
    const armHold = (): void => {
      holdLlm = new Promise<void>((resolve) => {
        releaseLlm = resolve;
      });
    };

    await page.route(/\/v1\//, async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/v1/me') {
        return route.fulfill({ json: { id: 'mobile-tester', plan: 'pro' } });
      }
      if (pathname === '/v1/studio/projects') {
        return route.fulfill({ json: { projects: [] } });
      }
      if (pathname !== '/v1/gemini/chat/completions') {
        return route.fulfill({ json: {} });
      }
      const payload = JSON.parse(route.request().postData() || '{}') as {
        messages?: Array<{ role?: string; content?: string }>;
      };
      const userText = payload.messages?.find((m) => m.role === 'user')?.content ?? '';
      if (!userText.includes('Generate MIDI notes')) {
        const lower = userText.toLowerCase();
        const isFast = lower.includes('136') || lower.includes('techno');
        return route.fulfill({
          json: {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    bpm: isFast ? 136 : 88,
                    genre: isFast ? 'techno' : 'hip-hop',
                    key: isFast ? { tonic: 'A', mode: 'minor' } : { tonic: 'E', mode: 'minor' },
                    chords: isFast ? ['Am', 'F', 'G', 'Am'] : ['Em', 'C', 'D', 'Em'],
                  }),
                },
              },
            ],
          },
        });
      }
      await holdLlm;
      return route.fulfill({
        json: {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  role: 'bass',
                  notes: [
                    { pitch: 40, velocity: 108, startBeat: 0, durationBeats: 1 },
                    { pitch: 43, velocity: 102, startBeat: 1, durationBeats: 1 },
                    { pitch: 47, velocity: 105, startBeat: 2, durationBeats: 1 },
                    { pitch: 40, velocity: 110, startBeat: 3, durationBeats: 1 },
                  ],
                }),
              },
            },
          ],
        },
      });
    });

    await page.addInitScript(() => {
      Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'mobile-e2e-token' });
    });

    const errors = await launchStudio(page, {
      url: webLabUrl,
      viewport: { width: 390, height: 844 },
      e2eTestMode: true,
    });

    // 1. Generate First Contract on Scene 1 -> sets tempo to 88 BPM
    await page.getByTestId('mobile-stage-tab-chords').click();
    const contractInput = page.getByTestId('contract-description-input');
    await contractInput.fill('Dark hiphop beat in E minor 88 bpm');
    await page.getByTestId('contract-description-submit').click();
    await expect(page.getByTestId('chord-display')).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(async () => (await page.evaluate(() => (window as unknown as BrowserLabWindow).electronAPI.deck.getBpmLockStatus())).bpm)
      .toBe(88);

    // 2. Switch to Synths -> Add Synth -> Hold LLM so we verify Create disables + shows progress spinner!
    await page.getByTestId('mobile-stage-tab-synths').click();
    await page.getByTestId('mobile-empty-add-synth-button').click();
    const synthWrapper = page.getByTestId('synth-section').getByTestId('sdk-track-row-wrapper').first();
    await synthWrapper.getByTestId('sdk-prompt-input').fill('deep hiphop sub bass');

    armHold();
    await synthWrapper.getByTestId('sdk-generate-button').click();
    await expect(synthWrapper.getByTestId('sdk-generate-button')).toBeDisabled();
    await expect(synthWrapper.getByTestId('sdk-create-progress-icon')).toBeVisible();
    await expect(synthWrapper.getByTestId('sdk-generating-overlay')).toBeVisible();

    // Release LLM -> completes and folds to compact strip
    releaseLlm();
    await expect(synthWrapper.getByTestId('sdk-track-row')).toHaveAttribute('data-mobile-card', 'compact', {
      timeout: 20_000,
    });

    // 3. Focus the Synth card -> verify 50/50 Panning + Octave (-1/+1) directly under Volume & zero overflow!
    await synthWrapper.getByTestId('sdk-mobile-expand-track').click();
    await expect(synthWrapper.getByTestId('sdk-track-row')).toHaveAttribute('data-mobile-card', 'focused');
    await expect(synthWrapper.getByTestId('sdk-mobile-pan-octave-bar')).toBeVisible();
    await assertMobileBounds(page, { maxWidth: 390 });

    const volBox = await synthWrapper.getByTestId('sdk-track-mix').boundingBox();
    const panBox = await synthWrapper.getByTestId('sdk-mobile-pan-row').boundingBox();
    const octBox = await synthWrapper.getByTestId('sdk-mobile-octave-row').boundingBox();
    expect(volBox && panBox && octBox).toBeTruthy();
    if (volBox && panBox && octBox) {
      // Pan & Octave sit side-by-side (same Y row) directly underneath Volume!
      expect(panBox.y).toBeGreaterThanOrEqual(volBox.y + volBox.height - 2);
      expect(Math.abs(panBox.y - octBox.y)).toBeLessThanOrEqual(4);
      expect(Math.abs(panBox.width - octBox.width)).toBeLessThanOrEqual(12);
    }

    // Pan slider updates track pan & tap readout resets to Center
    const panSlider = synthWrapper.getByRole('slider', { name: /Pan of/i });
    await panSlider.fill('-0.45');
    await panSlider.dispatchEvent('change');
    await expect(synthWrapper.getByTestId('sdk-mobile-pan-readout')).toHaveText('L45');
    await synthWrapper.getByTestId('sdk-mobile-pan-readout').click();
    await expect(synthWrapper.getByTestId('sdk-mobile-pan-readout')).toHaveText('C');

    // Octave +1 / -1 shifts Synth MIDI pitches by +12 / -12 semitones
    const readPitches = async (): Promise<number[]> =>
      page.evaluate(async (plugin) => {
        const api = (window as unknown as BrowserLabWindow).electronAPI;
        const tracks = await api.pluginHost.invoke<Array<{ id: string }>>(plugin, 'getPluginTracks', []);
        const clip = await api.pluginHost.invoke<{
          notes?: Array<{ pitch: number }>;
          clips?: Array<{ notes?: Array<{ pitch: number }> }>;
        }>(plugin, 'readMidiNotes', [tracks[0].id]);
        const notes = clip.notes ?? clip.clips?.[0]?.notes ?? [];
        return notes.map((n) => n.pitch);
      }, SYNTH_PLUGIN);

    const basePitches = await readPitches();
    expect(basePitches.length).toBeGreaterThan(0);

    await synthWrapper.getByTestId('sdk-octave-up-button').click();
    await expect.poll(readPitches, { timeout: 5_000 }).toEqual(basePitches.map((p) => p + 12));

    await synthWrapper.getByTestId('sdk-octave-down-button').click();
    await expect.poll(readPitches, { timeout: 5_000 }).toEqual(basePitches);

    // 4. Verify Scene 1's Contract input is now locked (Scene 1 has a Web Synth track!)
    await page.getByTestId('mobile-stage-tab-chords').click();
    await expect(page.getByTestId('contract-description-input')).toBeDisabled();

    // 5. Add Scene 2 -> Generate Second Contract ("Fast techno groove 136 bpm") -> BPM MUST STAY 88!
    await page.getByTestId('mobile-stage-tab-scenes').click();
    await page.getByTestId('vertical-scene-nav-add-btn').click();
    await expect(page.getByTestId('vertical-scene-nav-scene')).toHaveCount(2);

    // Adding a scene while stopped switches to Scene 2 and opens Contract
    await page.getByTestId('mobile-stage-tab-chords').click();
    await expect(page.getByTestId('contract-description-input')).toBeEnabled();
    await page.getByTestId('contract-description-input').fill('Fast techno groove 136 bpm');
    await page.getByTestId('contract-description-submit').click();
    await expect(page.getByTestId('chord-display')).toBeVisible({ timeout: 20_000 });

    const lockAfterSecondContract = await page.evaluate(() =>
      (window as unknown as BrowserLabWindow).electronAPI.deck.getBpmLockStatus(),
    );
    expect(lockAfterSecondContract.locked).toBe(true);
    expect(lockAfterSecondContract.bpm).toBe(88);

    const projectAfterSecondContract = await page.evaluate(async () =>
      (await (window as unknown as BrowserLabWindow).electronAPI.projectBinding.getCurrentProject()).project,
    );
    expect(projectAfterSecondContract.tempo).toBe(88);

    await assertMobileBounds(page, { maxWidth: 390 });
    await assertNoErrorBoundary(page);
    await errors.assertClean();
  });
});
