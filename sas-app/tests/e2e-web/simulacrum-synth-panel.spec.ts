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
