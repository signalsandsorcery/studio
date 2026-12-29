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
  expect(manifestText).not.toContain('desktopBuckets');
  expect(manifestText).not.toContain('desktopCategories');

  // 3. Generate 4 distinct Synth Panel tracks -> verify obfuscated `<Name> (<Category>)` badge (no -Hi/-Low) & UNMUTED by default!
  await openPanel(page, 'synths');
  const synthSection = page.getByTestId('synth-section');

  const testCases = [
    { prompt: 'deep 303 acid bass', expectedBucketRe: /\(Basses\)$/ },
    { prompt: 'vintage jupiter synth brass', expectedBucketRe: /\(Brass\)$/ },
    { prompt: 'warm lush analog pad', expectedBucketRe: /\(Pads\)$/ },
    { prompt: 'wooden marimba melody', expectedBucketRe: /\(Mallets\)$/ },
  ];

  const screenshotDir = process.env.MOBILE_SCREENSHOT_DIR || '';

  for (let i = 0; i < testCases.length; i++) {
    const rowsBefore = await synthSection.getByTestId('sdk-track-row-wrapper').count();
    if (rowsBefore <= i) {
      await page.getByTestId('add-synth-track-button').click();
    }
    const row = synthSection.getByTestId('sdk-track-row-wrapper').nth(i);
    await expect(row).toBeVisible();
    // Before first generation, primary MIDI button says "Create"
    await expect(row.getByTestId('sdk-generate-button')).toHaveText('Create');
    await row.getByTestId('sdk-prompt-input').fill(testCases[i].prompt);
    if (i === 0 && screenshotDir) {
      await synthSection.screenshot({ path: `${screenshotDir}/desktop-0-synth-row-create.png` });
    }
    await row.getByTestId('sdk-generate-button').click();

    const badge = row.getByTestId('sdk-active-preset-badge');
    await expect(badge).toBeVisible({ timeout: 10_000 });
    // After MIDI generation, primary MIDI button switches to "Re-gen"
    await expect(row.getByTestId('sdk-generate-button')).toHaveText('Re-gen');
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

  // Legacy transitional bottom web-synth-preset-picker bar must NEVER be rendered
  await expect(synthSection.getByTestId('web-synth-preset-picker')).toHaveCount(0);

  // Verify strict 2-row hardware button grid alignment on desktop Synth rows (no overlapping borders, exact column edges)
  const firstSynthRow = synthSection.getByTestId('sdk-track-row-wrapper').first();
  const gridRects = await firstSynthRow.evaluate((wrapper) => {
    const box = (tid: string) => {
      const r = wrapper.querySelector(`[data-testid="${tid}"]`)?.getBoundingClientRect();
      return r
        ? {
            left: Math.round(r.left),
            right: Math.round(r.right),
            top: Math.round(r.top),
            height: Math.round(r.height),
          }
        : null;
    };
    return {
      prompt: box('sdk-prompt-input'),
      gen: box('sdk-generate-button'),
      dice: box('sdk-shuffle-button'),
      sim: box('sdk-shuffle-similar-button'),
      copy: box('sdk-copy-button'),
      fx: box('sdk-fx-button'),
      freeze: box('sdk-track-freeze-badge'),
      mute: box('sdk-mute-button'),
      solo: box('sdk-solo-button'),
      del: box('sdk-delete-button'),
      sound: box('sdk-plugin-button'),
    };
  });
  expect(gridRects.gen).not.toBeNull();
  expect(gridRects.dice).not.toBeNull();
  expect(gridRects.sim).not.toBeNull();
  // [🎲] and [≈] sit side-by-side with a clean 4px gutter (zero border overlap!) and match [Re-gen]'s outer left & right edges!
  expect(Math.abs(gridRects.gen!.left - gridRects.dice!.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(gridRects.gen!.right - gridRects.sim!.right)).toBeLessThanOrEqual(1);
  expect(gridRects.sim!.left - gridRects.dice!.right).toBeGreaterThanOrEqual(3);
  // Copy spans cleanly over [FX | ❄] (or FX alone when freeze is absent); M aligns over S; Delete aligns over Sound chevron!
  expect(Math.abs(gridRects.copy!.left - gridRects.fx!.left)).toBeLessThanOrEqual(1);
  const col2RightBottom = gridRects.freeze ? gridRects.freeze.right : gridRects.fx!.right;
  expect(Math.abs(gridRects.copy!.right - col2RightBottom)).toBeLessThanOrEqual(1);
  expect(Math.abs(gridRects.mute!.left - gridRects.solo!.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(gridRects.mute!.right - gridRects.solo!.right)).toBeLessThanOrEqual(1);
  expect(Math.abs(gridRects.del!.left - gridRects.sound!.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(gridRects.del!.right - gridRects.sound!.right)).toBeLessThanOrEqual(1);
  // Every cell in Row 1 shares identical top & height; every cell in Row 2 (including ❄) shares identical top & height!
  for (const r1 of [gridRects.gen!, gridRects.copy!, gridRects.mute!, gridRects.del!]) {
    expect(Math.abs(r1.top - gridRects.gen!.top)).toBeLessThanOrEqual(1);
    expect(r1.height).toBe(24);
  }
  const row2Cells = [gridRects.dice!, gridRects.sim!, gridRects.fx!, gridRects.solo!, gridRects.sound!];
  if (gridRects.freeze) row2Cells.push(gridRects.freeze);
  for (const r2 of row2Cells) {
    expect(Math.abs(r2.top - gridRects.dice!.top)).toBeLessThanOrEqual(1);
    expect(r2.height).toBe(24);
  }
  if (screenshotDir) {
    await synthSection.screenshot({ path: `${screenshotDir}/desktop-1-synth-rows-grid.png` });
  }

  // 4. Shuffle Track 2 -> stays in Brass bucket, changes preset, keeps 100% of MIDI notes identical!
  const readPluginTrackMidi = (pluginId: string, trackIndex: number) =>
    page.evaluate(
      async ({ pid, idx }) => {
        const api = (window as unknown as {
          electronAPI: {
            projectBinding: { getCurrentProject(): Promise<{ project: { activeSceneId: string } }> };
            pluginHost: { invoke(p: string, m: string, a: unknown[], s?: string): Promise<unknown> };
          };
        }).electronAPI;
        const { project } = await api.projectBinding.getCurrentProject();
        const tracks = (await api.pluginHost.invoke(pid, 'getPluginTracks', [], project.activeSceneId)) as Array<{
          id: string;
        }>;
        const clip = (await api.pluginHost.invoke(
          pid,
          'getSceneData',
          [project.activeSceneId, `track:${tracks[idx].id}:midi`],
          project.activeSceneId,
        )) as { notes?: Array<{ pitch: number; startBeat: number; durationBeats: number }> };
        const notes = Array.isArray(clip) ? clip : (clip?.notes ?? []);
        return notes.map((n) => `${n.pitch}@${n.startBeat.toFixed(3)}:${n.durationBeats.toFixed(2)}`).join(',');
      },
      { pid: pluginId, idx: trackIndex },
    );

  const brassRow = synthSection.getByTestId('sdk-track-row-wrapper').nth(1);
  const brassMidiBeforeShuffle = await readPluginTrackMidi('@signalsandsorcery/synth-generator', 1);
  const beforeShuffle = ((await brassRow.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim();
  await brassRow.getByTestId('sdk-shuffle-button').click();
  await expect(brassRow.getByTestId('sdk-active-preset-badge')).not.toHaveText(beforeShuffle, {
    timeout: 5_000,
  });
  const afterShuffle = ((await brassRow.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim();
  const brassMidiAfterShuffle = await readPluginTrackMidi('@signalsandsorcery/synth-generator', 1);
  console.log(`[Shuffle Track 2] "${beforeShuffle}" -> "${afterShuffle}" (MIDI unchanged=${brassMidiBeforeShuffle === brassMidiAfterShuffle})`);
  expect(afterShuffle).toMatch(/\(Brass\)$/);
  expect(afterShuffle).not.toMatch(/-(Hi|Low)\)/i);
  expect(afterShuffle).not.toContain('·');
  expect(afterShuffle).not.toMatch(FORBIDDEN_SYNTH_BRANDS_RE);
  expect(brassMidiAfterShuffle).toBe(brassMidiBeforeShuffle);

  // 4b-similar. Desktop `[ Shuffle | ≈ ]` button walks acoustic cousins on Track 3 (Pad) while keeping MIDI unchanged!
  const padRow = synthSection.getByTestId('sdk-track-row-wrapper').nth(2);
  const padSimilarBtn = padRow.getByTestId('sdk-shuffle-similar-button');
  await expect(padSimilarBtn).toBeVisible();
  const padPresetAnchor = ((await padRow.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim();
  const padMidiBeforeSimilar = await readPluginTrackMidi('@signalsandsorcery/synth-generator', 2);
  await padSimilarBtn.click();
  await expect(padRow.getByTestId('sdk-active-preset-badge')).not.toHaveText(padPresetAnchor, { timeout: 5_000 });
  const padCousin1 = ((await padRow.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim();
  await padSimilarBtn.click();
  await expect(padRow.getByTestId('sdk-active-preset-badge')).not.toHaveText(padCousin1, { timeout: 5_000 });
  const padCousin2 = ((await padRow.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim();
  console.log(`[Desktop Similar Walk] "${padPresetAnchor}" -> "${padCousin1}" -> "${padCousin2}"`);
  expect(padCousin1).toMatch(/\(Pads\)$/);
  expect(padCousin2).toMatch(/\(Pads\)$/);
  expect(padCousin1).not.toMatch(/-(Hi|Low)\)/i);
  expect(padCousin2).not.toMatch(/-(Hi|Low)\)/i);
  expect(padCousin2).not.toBe(padPresetAnchor);
  expect(await readPluginTrackMidi('@signalsandsorcery/synth-generator', 2)).toBe(padMidiBeforeSimilar);

  // 4b. Regenerate MIDI on Track 2 -> non-empty, changes MIDI notes, and keeps the shuffled preset unchanged across reload!
  await brassRow.getByTestId('sdk-generate-button').click();
  await page.getByTestId('track-regenerate-confirm-confirm').click();
  await expect
    .poll(() => readPluginTrackMidi('@signalsandsorcery/synth-generator', 1), { timeout: 10_000 })
    .not.toBe(brassMidiAfterShuffle);
  const brassMidiAfterRegen = await readPluginTrackMidi('@signalsandsorcery/synth-generator', 1);
  expect(brassMidiAfterRegen.length).toBeGreaterThan(0);
  expect(((await brassRow.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim()).toBe(afterShuffle);

  // 4c. Desktop Drum High-Hats: Create -> Shuffle swaps sample & keeps MIDI -> Regenerate swaps MIDI & keeps sample!
  await openPanel(page, 'drums');
  const drumSection = page.getByTestId('drum-section');
  if ((await drumSection.getByTestId('sdk-track-row-wrapper').count()) === 0) {
    await page.getByTestId('add-drum-track-button').click();
  }
  const hatRow = drumSection.getByTestId('sdk-track-row-wrapper').first();
  await expect(hatRow.getByTestId('sdk-shuffle-similar-button')).toHaveCount(0);
  await hatRow.getByTestId('sdk-prompt-input').fill('high hats');
  await expect(hatRow.getByTestId('sdk-generate-button')).toHaveText('Create');
  await hatRow.getByTestId('sdk-generate-button').click();
  await expect(hatRow.getByTestId('sdk-active-preset-badge')).toBeVisible({ timeout: 10_000 });
  await expect(hatRow.getByTestId('sdk-generate-button')).toHaveText('Re-gen');
  if (screenshotDir) {
    await drumSection.screenshot({ path: `${screenshotDir}/desktop-2-drum-row-grid.png` });
  }
  const hatSample1 = ((await hatRow.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim();
  const hatMidi1 = await readPluginTrackMidi('@signalsandsorcery/drum-generator', 0);
  expect(hatMidi1.length).toBeGreaterThan(0);

  await hatRow.getByTestId('sdk-shuffle-button').click();
  await expect(hatRow.getByTestId('sdk-active-preset-badge')).not.toHaveText(hatSample1, { timeout: 5_000 });
  const hatSample2 = ((await hatRow.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim();
  expect(await readPluginTrackMidi('@signalsandsorcery/drum-generator', 0)).toBe(hatMidi1);

  await hatRow.getByTestId('sdk-generate-button').click();
  await page.getByTestId('track-regenerate-confirm-confirm').click();
  await expect
    .poll(() => readPluginTrackMidi('@signalsandsorcery/drum-generator', 0), { timeout: 10_000 })
    .not.toBe(hatMidi1);
  expect(((await hatRow.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim()).toBe(hatSample2);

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
    // Create the new project through the actual UI Project -> New Project... name prompt modal!
    const signupGate = page.getByTestId('signup-gate-continue-guest');
    if (await signupGate.isVisible().catch(() => false)) {
      await signupGate.click();
    }
    await page.getByTitle('Project options').click();
    await page.getByTestId('project-menu-new').click();
    const nameModal = page.getByTestId('new-project-modal');
    await expect(nameModal).toBeVisible();
    const nameInput = nameModal.getByTestId('new-project-name-input');
    await expect(nameInput).toHaveValue('');
    await expect(nameModal.getByTestId('new-project-submit-button')).toBeDisabled();
    await nameInput.fill(projectName);
    await expect(nameModal.getByTestId('new-project-submit-button')).toBeEnabled();
    await nameModal.getByTestId('new-project-submit-button').click();
    await expect(nameModal).toBeHidden();

    // Verify bound project name immediately matches the user-entered name (never "Untitled")
    const activeBoundName = await page.evaluate(async () => {
      const st = await (window as unknown as {
        electronAPI: { binding: { getState(): Promise<{ boundProject?: { projectName?: string } }> } };
      }).electronAPI.binding.getState();
      return st.boundProject?.projectName ?? '';
    });
    expect(activeBoundName).toBe(projectName);

    // Open Contract section, describe the scene, and click 🎲 ("Generate new key and chords")
    await openPanel(page, 'chords');
    await page.getByTestId('contract-description-input').fill('punchy groove');
    await page.getByTestId('contract-description-submit').click();
    await expect(page.getByTestId('chord-display').first()).toBeVisible({ timeout: 15_000 });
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
    expect(badgeText).toMatch(/\(Basses\)$/);
    expect(badgeText).not.toMatch(/-(Hi|Low)\)/i);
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

test('mobile Android Chrome 360x740: single-operation stage tabs, hero focus card auto-reverts to compact strip, drum high-hat & synth MIDI regenerate vs sound shuffle, and reload persistence @web @mobile', async ({
  browser,
}) => {
  const screenshotDir = process.env.MOBILE_SCREENSHOT_DIR || '';
  const context = await browser.newContext({
    viewport: { width: 360, height: 740 },
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const readTrackMidi = (pluginId: string, idx: number) =>
    page.evaluate(
      async ({ pid, i }) => {
        const api = (window as unknown as {
          electronAPI: {
            projectBinding: { getCurrentProject(): Promise<{ project: { activeSceneId: string } }> };
            pluginHost: { invoke(p: string, m: string, a: unknown[], s?: string): Promise<unknown> };
          };
        }).electronAPI;
        const { project } = await api.projectBinding.getCurrentProject();
        const tracks = (await api.pluginHost.invoke(pid, 'getPluginTracks', [], project.activeSceneId)) as Array<{
          id: string;
        }>;
        const clip = (await api.pluginHost.invoke(
          pid,
          'getSceneData',
          [project.activeSceneId, `track:${tracks[i].id}:midi`],
          project.activeSceneId,
        )) as { notes?: Array<{ pitch: number; startBeat: number; durationBeats: number }> };
        const notes = Array.isArray(clip) ? clip : (clip?.notes ?? []);
        return notes.map((n) => `${n.pitch}@${n.startBeat.toFixed(3)}:${n.durationBeats.toFixed(2)}`).join(',');
      },
      { pid: pluginId, i: idx },
    );

  try {
    await listenAtSpeakers(page);
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('mobile-stage-tabs')).toBeVisible({ timeout: 15_000 });

    const gateClose = page.getByTestId('signup-gate-close');
    if (await gateClose.isVisible().catch(() => false)) {
      await gateClose.click();
    }

    // 0. Create a named project on mobile via Project -> New Project... modal (never "Untitled")
    await page.getByTitle('Project options').click();
    await page.getByTestId('project-menu-new').click();
    const mobileNewModal = page.getByTestId('new-project-modal');
    await expect(mobileNewModal).toBeVisible();
    await mobileNewModal.getByTestId('new-project-name-input').fill('Midnight Techno');
    await mobileNewModal.getByTestId('new-project-submit-button').click();
    await expect(mobileNewModal).toBeHidden();
    await page.getByTitle('Project options').click();
    await expect(page.locator('body')).toContainText('Midnight Techno');
    await page.getByTitle('Project options').click();

    // 1. Verify single-operation mobile stage switcher is pinned cleanly at the top with zero horizontal overflow
    const stageBounds = await page.evaluate(() => {
      const tabs = document.querySelector('[data-testid="mobile-stage-tabs"]')?.getBoundingClientRect();
      const footer = document.querySelector('[data-testid="workstation-floating-footer"]')?.getBoundingClientRect();
      return {
        tabsTop: tabs ? Math.round(tabs.top) : -1,
        tabsBottom: tabs ? Math.round(tabs.bottom) : -1,
        footerTop: footer ? Math.round(footer.top) : 740,
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    expect(stageBounds.tabsTop).toBeGreaterThan(0);
    expect(stageBounds.tabsBottom).toBeLessThan(165);
    expect(stageBounds.overflowX).toBe(0);

    // 2. Configure 8-bar Techno minor chords on Chords stage -> verify Drums & Synths tabs remain pinned at top!
    await page.getByTestId('mobile-stage-tab-chords').click();
    await page.getByTestId('scene-bars-option-8').click();
    await page.getByTestId('contract-description-input').fill('Techno minor chords');
    await page.getByTestId('contract-description-submit').click();
    await expect(page.getByTestId('chord-display')).toBeVisible();
    if (screenshotDir) {
      await page.screenshot({ path: `${screenshotDir}/mobile-1-chords.png` });
    }

    // 3. Jump to Drums stage via mobile quick-jump -> empty state card -> Add Drum Layer -> HERO FOCUS CARD!
    await page.getByTestId('mobile-chords-goto-drums').click();
    await expect(page.getByTestId('mobile-empty-drums-card')).toBeVisible();
    if (screenshotDir) {
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${screenshotDir}/mobile-2-empty-drums.png` });
    }
    await page.getByTestId('mobile-empty-add-drum-button').click();

    const drumSection = page.getByTestId('drum-section');
    const hatWrapper = drumSection.getByTestId('sdk-track-row-wrapper').first();
    const hatCard = hatWrapper.getByTestId('sdk-track-row');
    await expect(hatCard).toHaveAttribute('data-mobile-card', 'focused');
    await hatWrapper.getByTestId('sdk-prompt-input').fill('high hats');
    await expect(hatWrapper.getByTestId('sdk-generate-button')).toBeEnabled();
    if (screenshotDir) {
      await page.waitForTimeout(200);
      await page.screenshot({ path: `${screenshotDir}/mobile-3-focus-composing.png` });
    }

    // Press Create Track -> conjures -> MUST AUTOMATICALLY REVERT OUT OF FOCUS into a compact strip!
    await hatWrapper.getByTestId('sdk-generate-button').click();
    await expect(hatCard).toHaveAttribute('data-mobile-card', 'compact', { timeout: 10_000 });
    await expect(page.getByTestId('mobile-stage-count-drums')).toHaveText('1');

    const compactHatHeight = await hatCard.evaluate((el) => Math.round(el.getBoundingClientRect().height));
    console.log(`[Mobile Compact Hat Strip Height] ${compactHatHeight}px`);
    expect(compactHatHeight).toBeLessThanOrEqual(72);

    const hatSample1 = ((await hatWrapper.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim();
    const hatMidi1 = await readTrackMidi('@signalsandsorcery/drum-generator', 0);
    expect(hatSample1.length).toBeGreaterThan(0);
    expect(hatMidi1.length).toBeGreaterThan(0);

    // 4. Tap 🎲 Shuffle directly on the Compact Hi-Hat Strip -> sample changes, MIDI notes stay 100% IDENTICAL!
    await hatWrapper.getByTestId('sdk-shuffle-button').click();
    await expect(hatWrapper.getByTestId('sdk-active-preset-badge')).not.toHaveText(hatSample1, { timeout: 5_000 });
    const hatSample2 = ((await hatWrapper.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim();
    const hatMidiAfterShuffle = await readTrackMidi('@signalsandsorcery/drum-generator', 0);
    expect(hatMidiAfterShuffle).toBe(hatMidi1);

    // 5. Tap the Compact Hi-Hat Strip to enter Focus Mode -> tap "↻ Regenerate MIDI" -> confirm ->
    //    hi-hat MIDI rhythm MUST CHANGE, hat sample MUST STAY PRESERVED, and card MUST AUTO-REVERT to compact!
    await hatWrapper.getByTestId('sdk-mobile-expand-track').click();
    await expect(hatCard).toHaveAttribute('data-mobile-card', 'focused');
    await expect(hatWrapper.getByTestId('sdk-generate-button')).toContainText('Regenerate MIDI');
    await hatWrapper.getByTestId('sdk-generate-button').click();
    await page.getByTestId('track-regenerate-confirm-confirm').click();

    await expect
      .poll(() => readTrackMidi('@signalsandsorcery/drum-generator', 0), { timeout: 10_000 })
      .not.toBe(hatMidi1);
    await expect(hatCard).toHaveAttribute('data-mobile-card', 'compact', { timeout: 10_000 });
    const hatMidi2 = await readTrackMidi('@signalsandsorcery/drum-generator', 0);
    const hatSampleAfterRegen = ((await hatWrapper.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim();
    console.log(`[Mobile Drums Regen] sampleBefore="${hatSample2}" sampleAfter="${hatSampleAfterRegen}" midiChanged=${hatMidi2 !== hatMidi1}`);
    expect(hatMidi2).not.toBe(hatMidi1);
    expect(hatSampleAfterRegen).toBe(hatSample2);

    // 6. Switch to Synths stage -> create Bass + Pad tracks -> verify single-operation focus & auto-revert!
    await page.getByTestId('mobile-stage-tab-synths').click();
    await expect(page.getByTestId('mobile-empty-synth-card')).toBeVisible();
    await page.getByTestId('mobile-empty-add-synth-button').click();

    const synthSection = page.getByTestId('synth-section');
    const bassWrapper = synthSection.getByTestId('sdk-track-row-wrapper').nth(0);
    const bassCard = bassWrapper.getByTestId('sdk-track-row');
    await expect(bassCard).toHaveAttribute('data-mobile-card', 'focused');
    await bassWrapper.getByTestId('sdk-prompt-input').fill('driving techno bass');
    await bassWrapper.getByTestId('sdk-generate-button').click();
    await expect(bassCard).toHaveAttribute('data-mobile-card', 'compact', { timeout: 10_000 });
    await expect(page.getByTestId('mobile-stage-count-synths')).toHaveText('1');

    // Add 2nd Synth track via inline thumb button -> Track 2 focuses while Track 1 stays compact!
    await page.getByTestId('mobile-inline-add-synth-button').click();
    const padWrapper = synthSection.getByTestId('sdk-track-row-wrapper').nth(1);
    const padCard = padWrapper.getByTestId('sdk-track-row');
    await expect(padCard).toHaveAttribute('data-mobile-card', 'focused');
    await expect(bassCard).toHaveAttribute('data-mobile-card', 'compact');
    await padWrapper.getByTestId('sdk-prompt-input').fill('dark lush pad');
    await padWrapper.getByTestId('sdk-generate-button').click();
    await expect(padCard).toHaveAttribute('data-mobile-card', 'compact', { timeout: 10_000 });
    await expect(page.getByTestId('mobile-stage-count-synths')).toHaveText('2');

    if (screenshotDir) {
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${screenshotDir}/mobile-4-compact-mix.png` });
    }

    // 7. Synth Shuffle vs Synth MIDI Regenerate on Mobile:
    const bassPreset1 = ((await bassWrapper.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim();
    const bassMidi1 = await readTrackMidi('@signalsandsorcery/synth-generator', 0);
    expect(bassPreset1).toMatch(/\(Basses\)$/);
    expect(bassPreset1).not.toMatch(/-(Hi|Low)\)/i);
    expect(bassPreset1).not.toMatch(FORBIDDEN_SYNTH_BRANDS_RE);

    // Shuffle preset on compact strip -> preset changes, MIDI unchanged
    await bassWrapper.getByTestId('sdk-shuffle-button').click();
    await expect(bassWrapper.getByTestId('sdk-active-preset-badge')).not.toHaveText(bassPreset1, { timeout: 5_000 });
    const bassPreset2 = ((await bassWrapper.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim();
    expect(bassPreset2).toMatch(/\(Basses\)$/);
    expect(bassPreset2).not.toMatch(/-(Hi|Low)\)/i);
    expect(await readTrackMidi('@signalsandsorcery/synth-generator', 0)).toBe(bassMidi1);

    // Focus Bass -> verify zero extra similar button on mobile Focused Edit Card -> open Presets drawer!
    await expect(bassWrapper.getByTestId('sdk-shuffle-similar-button')).toHaveCount(0);
    await bassWrapper.getByTestId('sdk-mobile-expand-track').click();
    await expect(bassCard).toHaveAttribute('data-mobile-card', 'focused');
    await expect(bassWrapper.getByTestId('sdk-shuffle-similar-button')).toHaveCount(0);
    if (screenshotDir) {
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${screenshotDir}/mobile-5-focus-edit-existing.png` });
    }
    await bassWrapper.getByTestId('sdk-plugin-button').click();
    const bassDrawer = bassWrapper.getByTestId('sdk-track-drawer');
    await expect(bassDrawer).toBeVisible();

    // Inside Presets -> History: tap `≈ Try Similar`, star `★` into cross-project Favorites, and test `🚫` Hide + Reset!
    const drawerSimilarBtn = bassDrawer.getByTestId('sdk-drawer-similar-button');
    await expect(drawerSimilarBtn).toBeVisible();
    await drawerSimilarBtn.click();
    await expect(bassDrawer.getByTestId('sdk-history-entry')).toHaveCount(3, { timeout: 5_000 });
    const bassPresetSimilar = ((await bassDrawer.getByTestId('sdk-history-entry').first().textContent()) ?? '')
      .replace(/●\s*current.*$/i, '')
      .trim();
    expect(bassPresetSimilar).not.toBe(bassPreset2);
    expect(await readTrackMidi('@signalsandsorcery/synth-generator', 0)).toBe(bassMidi1);

    // Star current cousin -> appears in `★ Favorites (1)` cross-project section!
    await bassDrawer.getByTestId('sdk-history-favorite').first().click();
    await expect(bassDrawer.getByTestId('sdk-global-favorites-section')).toBeVisible();
    await expect(bassDrawer.getByTestId('sdk-global-favorite-apply')).toHaveCount(1);

    // Hide older entry from shuffle -> shows `1 preset hidden from shuffle` + Reset -> tap Reset!
    await bassDrawer.getByTestId('sdk-history-hide-preset').last().click();
    await expect(bassDrawer.getByTestId('sdk-hidden-presets-bar')).toContainText('1 preset hidden from shuffle');
    if (screenshotDir) {
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${screenshotDir}/mobile-6-presets-drawer.png` });
    }
    await bassDrawer.getByTestId('sdk-reset-hidden-presets').click();
    await expect(bassDrawer.getByTestId('sdk-hidden-presets-bar')).toHaveCount(0);

    await bassWrapper.getByTestId('sdk-plugin-button').click();

    await bassWrapper.getByTestId('sdk-generate-button').click();
    await page.getByTestId('track-regenerate-confirm-confirm').click();
    await expect
      .poll(() => readTrackMidi('@signalsandsorcery/synth-generator', 0), { timeout: 10_000 })
      .not.toBe(bassMidi1);
    await expect(bassCard).toHaveAttribute('data-mobile-card', 'compact', { timeout: 10_000 });
    const activeBassAfterRegen = ((await bassWrapper.getByTestId('sdk-active-preset-badge').textContent()) ?? '').trim();
    expect(bassPresetSimilar).toContain(activeBassAfterRegen);

    // Check Scenes stage tab too!
    await page.getByTestId('mobile-stage-tab-scenes').click();
    await expect(page.getByTestId('accordion-section-scenes')).toBeVisible();
    if (screenshotDir) {
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${screenshotDir}/mobile-7-scenes-stage.png` });
    }
    await page.getByTestId('mobile-stage-tab-synths').click();

    // 8. Cold Mobile Reload -> opens Synths stage automatically with compact strips visible above mini-player & plays real audio!
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('mobile-stage-tab-synths')).toHaveAttribute('aria-selected', 'true', {
      timeout: 10_000,
    });
    await expect(page.getByTestId('mobile-stage-count-drums')).toHaveText('1');
    await expect(page.getByTestId('mobile-stage-count-synths')).toHaveText('2');

    const reloadedStrips = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('[data-testid="synth-section"] [data-testid="sdk-track-row"]')];
      const footer = document.querySelector('[data-testid="workstation-floating-footer"]')?.getBoundingClientRect();
      return {
        modes: rows.map((r) => r.getAttribute('data-mobile-card')),
        bottoms: rows.map((r) => Math.round(r.getBoundingClientRect().bottom)),
        footerTop: footer ? Math.round(footer.top) : 740,
      };
    });
    console.log('[Mobile Reload Compact Strips]', reloadedStrips);
    expect(reloadedStrips.modes).toEqual(['compact', 'compact']);
    expect(reloadedStrips.bottoms.every((b) => b <= reloadedStrips.footerTop)).toBe(true);

    // Press Play on the mobile transport bar -> verify real stereo audio output from Drums + Simulacrum Synths!
    await page.getByTestId('deck-play-button').click();
    const [leftDb, rightDb] = await loudest(page, 1800);
    console.log(`[Mobile Live Mix Audio] Left=${leftDb.toFixed(1)} dB, Right=${rightDb.toFixed(1)} dB`);
    expect(leftDb).toBeGreaterThan(-40);
    expect(rightDb).toBeGreaterThan(-40);
    await page.getByTestId('deck-play-button').click();

    expect(pageErrors).toEqual([]);
  } finally {
    await context.close();
  }
});
