import { test, expect } from '@playwright/test';
import { openPanel } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { listenAtSpeakers, loudest } from './helpers/speakers';

type LabWindow = {
  processors: string[];
  electronAPI: {
    deck: {
      play(deck: string): Promise<{ success: boolean; error?: string }>;
      stop(deck: string): Promise<{ success: boolean }>;
    };
  };
};

const FORBIDDEN_SYNTH_BRANDS_RE = /\b(diva|serum|surge|vital|ob-?xf|msfa|dx7|open303|u-he|xfer)\b/i;
const TARGET_URL = process.env.WEB_LAB_URL || 'http://127.0.0.1:14173/lab/';

test('simulacrum-synth-panel: defaults to 3,369-preset obfuscated Simulacrum, leaves generated tracks unmuted, and renders live Wasm audio @web', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await listenAtSpeakers(page);
  await page.addInitScript(() => {
    const processors: string[] = [];
    Object.assign(window, { processors });
    window.AudioWorkletNode = new Proxy(AudioWorkletNode, {
      construct(target, args: ConstructorParameters<typeof AudioWorkletNode>) {
        processors.push(args[1]);
        return new target(...args);
      },
    });
  });

  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const txt = (document.body?.innerText || '').toUpperCase();
    return txt.includes('SCENES') && txt.includes('DRUMS') && txt.includes('SYNTHS');
  });

  const { plugin } = await openNewProject(page, 'Simulacrum Web Default');

  // 1. Verify Simulacrum is default (`isDefault: true`, `presetCount: 3369`) ahead of Surge XT (`isDefault: false`)
  const instruments = await plugin<Array<{ id: string; name: string; isDefault: boolean; presetCount: number }>>(
    'getAvailableInstruments',
    [],
  );
  expect(instruments[0]).toMatchObject({
    id: 'simulacrum-wasm',
    name: 'Simulacrum',
    isDefault: true,
    presetCount: 3369,
  });
  const surgeEntry = instruments.find((i) => i.name === 'Surge XT');
  if (surgeEntry) {
    expect(surgeEntry.isDefault).toBe(false);
  }

  // 2. Verify fetched manifest contains 0 third-party synth names
  const manifestText = await page.evaluate(async () => {
    const res = await fetch('/lab/instruments/simulacrum/patches/preset-manifest.json');
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching Simulacrum manifest`);
    return res.text();
  });
  expect(manifestText).not.toMatch(FORBIDDEN_SYNTH_BRANDS_RE);

  // 3. Generate 4 distinct Synth Panel tracks -> verify obfuscated `<Name> (<Bucket>)` badge & UNMUTED by default!
  await openPanel(page, 'synths');
  const synthSection = page.getByTestId('synth-section');

  const testCases = [
    { prompt: 'deep 303 acid bass', expectedBucketRe: /\(Basses-(Low|Hi)\)$/ },
    { prompt: 'vintage jupiter synth brass', expectedBucketRe: /\(Brass-(Low|Hi)\)$/ },
    { prompt: 'warm lush analog pad', expectedBucketRe: /\(Pads-(Low|Hi)\)$/ },
    { prompt: 'wooden marimba melody', expectedBucketRe: /\(Mallets-(Low|Hi)\)$/ },
  ];

  for (let i = 0; i < testCases.length; i++) {
    const rowsBefore = await synthSection.getByTestId('sdk-track-row-wrapper').count();
    if (rowsBefore <= i) {
      await page.getByTestId('add-synth-track-button').click();
    }
    const row = synthSection.getByTestId('sdk-track-row-wrapper').nth(i);
    await expect(row).toBeVisible();
    await row.getByTestId('sdk-prompt-input').fill(testCases[i].prompt);
    await row.getByTestId('sdk-generate-button').click();

    const badge = row.getByTestId('sdk-active-preset-badge');
    await expect(badge).toBeVisible({ timeout: 10_000 });
    const badgeText = ((await badge.textContent()) ?? '').trim();
    console.log(`[Track ${i + 1}] "${testCases[i].prompt}" -> "${badgeText}"`);
    expect(badgeText).toMatch(testCases[i].expectedBucketRe);
    expect(badgeText).not.toContain('·');
    expect(badgeText).not.toMatch(FORBIDDEN_SYNTH_BRANDS_RE);

    // Regression guard: newly generated synth tracks MUST NOT be muted by default!
    const muteBtn = row.getByTestId('sdk-mute-button');
    const ariaPressed = await muteBtn.getAttribute('aria-pressed');
    expect(ariaPressed).not.toBe('true');
  }

  // 4. Shuffle Track 2 -> stays in Brass bucket, changes preset, still has zero synth name
  const brassRow = synthSection.getByTestId('sdk-track-row-wrapper').nth(1);
  const beforeShuffle = ((await brassRow.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim();
  await brassRow.getByTestId('sdk-shuffle-button').click();
  await expect(brassRow.getByTestId('sdk-active-preset-badge')).not.toHaveText(beforeShuffle, {
    timeout: 5_000,
  });
  const afterShuffle = ((await brassRow.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim();
  console.log(`[Shuffle Track 2] "${beforeShuffle}" -> "${afterShuffle}"`);
  expect(afterShuffle).toMatch(/\(Brass-(Low|Hi)\)$/);
  expect(afterShuffle).not.toContain('·');
  expect(afterShuffle).not.toMatch(FORBIDDEN_SYNTH_BRANDS_RE);

  // 5. Press Play WITHOUT touching any mute button -> verify immediate audible stereo Wasm audio!
  const played = await page.evaluate(() =>
    (window as unknown as LabWindow).electronAPI.deck.play('loop-a'),
  );
  expect(played).toMatchObject({ success: true });

  const [leftDb, rightDb] = await loudest(page, 1800);
  console.log(`[Unmuted Live Wasm Audio] Left=${leftDb.toFixed(1)} dB, Right=${rightDb.toFixed(1)} dB`);
  expect(leftDb).toBeGreaterThan(-38);
  expect(rightDb).toBeGreaterThan(-38);

  const procs = await page.evaluate(() => (window as unknown as LabWindow).processors);
  expect(procs).toContain('wasm-instrument-synth');

  await page.evaluate(() => (window as unknown as LabWindow).electronAPI.deck.stop('loop-a'));
  expect(pageErrors).toEqual([]);
});

test('new projects with random chord progressions generate distinct chords and distinct Bass MIDI @web', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const txt = (document.body?.innerText || '').toUpperCase();
    return txt.includes('SCENES') && txt.includes('DRUMS') && txt.includes('SYNTHS');
  });

  const projectSnapshots: Array<{
    name: string;
    keyText: string;
    chordText: string;
    storedChords: string[];
    midiNotes: Array<{ pitch: number; startBeat: number; durationBeats: number; velocity: number }>;
    badgeText: string;
  }> = [];

  for (const projectName of ['Random Bass Project A', 'Random Bass Project B', 'Random Bass Project C']) {
    await openNewProject(page, projectName);

    // Open Contract section and click 🎲 ("Generate new key and chords")
    await openPanel(page, 'chords');
    const keyShuffleBtn = page.getByTestId('key-shuffle-button').first();
    await expect(keyShuffleBtn).toBeVisible();
    await keyShuffleBtn.click();

    // Wait for shuffle busy state to settle and read displayed chords & key
    await expect(keyShuffleBtn).toBeEnabled({ timeout: 10_000 });
    const chordDisplay = page.getByTestId('chord-display').first();
    await expect(chordDisplay).toBeVisible();
    const chordText = ((await chordDisplay.textContent()) ?? '').trim();

    // Generate a Bass track in the Synths panel (enabled by default on Web Lab)
    await openPanel(page, 'synths');
    const synthSection = page.getByTestId('synth-section');
    if ((await synthSection.getByTestId('sdk-track-row-wrapper').count()) === 0) {
      await page.getByTestId('add-synth-track-button').click();
    }
    const row = synthSection.getByTestId('sdk-track-row-wrapper').first();
    await expect(row).toBeVisible();
    await row.getByTestId('sdk-prompt-input').fill('punchy bass');
    await row.getByTestId('sdk-generate-button').click();

    const badge = row.getByTestId('sdk-active-preset-badge');
    await expect(badge).toBeVisible({ timeout: 10_000 });
    const badgeText = ((await badge.textContent()) ?? '').trim();
    expect(badgeText).toMatch(/\(Basses-(Low|Hi)\)$/);
    expect(badgeText).not.toMatch(FORBIDDEN_SYNTH_BRANDS_RE);

    // Read actual persisted scene chords & written MIDI clip notes from browser API
    const inspected = await page.evaluate(async () => {
      const api = (window as unknown as {
        electronAPI: {
          projectBinding: {
            getCurrentProject(): Promise<{
              project: {
                activeSceneId: string;
                scenes: Array<{
                  id: string;
                  chordProgression: { key: { tonic: string; mode: string }; chords: string[] };
                }>;
              };
            }>;
          };
          pluginHost: {
            invoke(pluginId: string, method: string, args: unknown[], sceneId?: string): Promise<unknown>;
          };
        };
      }).electronAPI;
      const { project } = await api.projectBinding.getCurrentProject();
      const scene = project.scenes.find((s) => s.id === project.activeSceneId) ?? project.scenes[0];
      const tracks = (await api.pluginHost.invoke(
        '@signalsandsorcery/synth-generator',
        'getPluginTracks',
        [],
        scene.id,
      )) as Array<{ id: string }>;
      const rawClip = (await api.pluginHost.invoke(
        '@signalsandsorcery/synth-generator',
        'getSceneData',
        [scene.id, `track:${tracks[0].id}:midi`],
        scene.id,
      )) as { notes?: Array<{ pitch: number; startBeat: number; durationBeats: number; velocity: number }> } | Array<{ pitch: number; startBeat: number; durationBeats: number; velocity: number }>;
      const notes = Array.isArray(rawClip) ? rawClip : (rawClip?.notes ?? []);
      return {
        keyText: `${scene.chordProgression.key.tonic} ${scene.chordProgression.key.mode}`,
        storedChords: scene.chordProgression.chords,
        midiNotes: notes,
      };
    });

    console.log(
      `[${projectName}] key=${inspected.keyText} chords=${[0, 4, 8, 12].map((i) => inspected.storedChords[i]).join(' - ')} notes=${inspected.midiNotes.length} firstPitches=${inspected.midiNotes.slice(0, 6).map((n) => n.pitch).join(',')}`,
    );

    expect(inspected.storedChords).toHaveLength(16);
    expect(inspected.midiNotes.length).toBeGreaterThanOrEqual(8);
    projectSnapshots.push({
      name: projectName,
      keyText: inspected.keyText,
      chordText,
      storedChords: inspected.storedChords,
      midiNotes: inspected.midiNotes,
      badgeText,
    });
  }

  const chordSigs = new Set(projectSnapshots.map((s) => s.storedChords.join(',')));
  const midiSigs = new Set(
    projectSnapshots.map((s) => s.midiNotes.map((n) => `${n.pitch}@${n.startBeat}:${n.durationBeats}`).join(',')),
  );
  expect(chordSigs.size).toBeGreaterThanOrEqual(2);
  expect(midiSigs.size).toBe(3);
  expect(pageErrors).toEqual([]);
});

test('mobile 360x740: 8-bar contract keeps Synths reachable, pressing Create again regenerates MIDI without changing sound, and reloading reveals existing tracks @web @mobile', async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 360, height: 740 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const txt = (document.body?.innerText || '').toUpperCase();
      return txt.includes('SCENES') && txt.includes('CONTRACT');
    });

    const gateClose = page.getByTestId('signup-gate-close');
    if (await gateClose.isVisible().catch(() => false)) {
      await gateClose.click();
    }

    // 1. Set 8-bar Techno minor chords contract (exact mobile screenshot repro)
    await openPanel(page, 'chords');
    await page.getByTestId('scene-bars-option-8').click();
    await page.getByTestId('contract-description-input').fill('Techno minor chords');
    await page.getByTestId('contract-description-submit').click();
    await expect(page.getByTestId('chord-display')).toBeVisible();

    // Verify Synths header remains visible on the 360x740 screen above the floating footer even with 8 bars open
    const bounds = await page.evaluate(() => {
      const synthsHdr = document.querySelector('[data-testid="accordion-section-synths"]')?.getBoundingClientRect();
      const footer = document.querySelector('[data-testid="workstation-floating-footer"]')?.getBoundingClientRect();
      return {
        synthsTop: synthsHdr ? Math.round(synthsHdr.top) : -1,
        synthsBottom: synthsHdr ? Math.round(synthsHdr.bottom) : -1,
        footerTop: footer ? Math.round(footer.top) : 740,
      };
    });
    console.log('[Mobile 8-bar Contract Bounds]', bounds);
    expect(bounds.synthsTop).toBeGreaterThan(0);
    expect(bounds.synthsBottom).toBeLessThanOrEqual(bounds.footerTop);

    // 2. Open Synths and generate a techno bass track
    await openPanel(page, 'synths');
    const synthSection = page.getByTestId('synth-section');
    if ((await synthSection.getByTestId('sdk-track-row-wrapper').count()) === 0) {
      await page.getByTestId('add-synth-track-button').click();
    }
    const row = synthSection.getByTestId('sdk-track-row-wrapper').first();
    await row.getByTestId('sdk-prompt-input').fill('techno bass');
    await row.getByTestId('sdk-generate-button').click();

    const badge = row.getByTestId('sdk-active-preset-badge');
    await expect(badge).toBeVisible({ timeout: 10_000 });
    const badgeBefore = ((await badge.textContent()) ?? '').trim();

    const readFirstTrackMidi = () =>
      page.evaluate(async () => {
        const api = (window as unknown as {
          electronAPI: {
            projectBinding: { getCurrentProject(): Promise<{ project: { activeSceneId: string } }> };
            pluginHost: { invoke(p: string, m: string, a: unknown[], s?: string): Promise<unknown> };
          };
        }).electronAPI;
        const { project } = await api.projectBinding.getCurrentProject();
        const tracks = (await api.pluginHost.invoke(
          '@signalsandsorcery/synth-generator',
          'getPluginTracks',
          [],
          project.activeSceneId,
        )) as Array<{ id: string }>;
        const clip = (await api.pluginHost.invoke(
          '@signalsandsorcery/synth-generator',
          'getSceneData',
          [project.activeSceneId, `track:${tracks[0].id}:midi`],
          project.activeSceneId,
        )) as { notes?: Array<{ pitch: number; startBeat: number; durationBeats: number }> };
        const notes = Array.isArray(clip) ? clip : (clip?.notes ?? []);
        return notes.map((n) => `${n.pitch}@${n.startBeat}:${n.durationBeats}`).join(',');
      });

    const midiTake1 = await readFirstTrackMidi();
    expect(midiTake1.length).toBeGreaterThan(0);

    // 3. Press Create AGAIN on the same track -> confirm Replace -> MUST regenerate MIDI and KEEP the same sound!
    await row.getByTestId('sdk-generate-button').click();
    const confirmReplace = page.getByTestId('track-regenerate-confirm-confirm');
    await expect(confirmReplace).toBeVisible({ timeout: 5_000 });
    await confirmReplace.click();

    await expect.poll(readFirstTrackMidi, { timeout: 10_000 }).not.toBe(midiTake1);
    const midiTake2 = await readFirstTrackMidi();
    const badgeAfter = ((await badge.textContent()) ?? '').trim();
    console.log(`[Mobile Re-Create] badgeBefore="${badgeBefore}" badgeAfter="${badgeAfter}" take1Len=${midiTake1.length} take2Len=${midiTake2.length}`);
    expect(midiTake2).not.toBe(midiTake1);
    expect(badgeAfter).toBe(badgeBefore);

    // 4. Reload the mobile page -> Synths must open automatically so existing tracks are immediately visible on screen!
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(
      page.getByTestId('accordion-section-synths').locator('[aria-expanded]').first(),
    ).toHaveAttribute('aria-expanded', 'true', { timeout: 10_000 });

    const reloadedRow = page.getByTestId('synth-section').getByTestId('sdk-track-row-wrapper').first();
    await expect(reloadedRow).toBeVisible({ timeout: 10_000 });
    const rowViewportPos = await page.evaluate(() => {
      const r = document.querySelector('[data-testid="synth-section"] [data-testid="sdk-track-row-wrapper"]')?.getBoundingClientRect();
      const f = document.querySelector('[data-testid="workstation-floating-footer"]')?.getBoundingClientRect();
      return {
        rowTop: r ? Math.round(r.top) : -1,
        rowBottom: r ? Math.round(r.bottom) : -1,
        footerTop: f ? Math.round(f.top) : 740,
      };
    });
    console.log('[Mobile Reload Track Row Position]', rowViewportPos);
    expect(rowViewportPos.rowTop).toBeGreaterThan(0);
    expect(rowViewportPos.rowBottom).toBeLessThanOrEqual(rowViewportPos.footerTop);
    expect(pageErrors).toEqual([]);
  } finally {
    await context.close();
  }
});
