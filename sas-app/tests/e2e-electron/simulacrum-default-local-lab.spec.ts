import { cpSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { buildSasplayZip } from '../../src/renderer/services/browserSasplayExport';
import { sha256HexSync, base64ToUint8Array } from '../../src/shared/utils/sha256-sync';
import { SYNTH } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated, isolatedWithPlugins } from './isolated-profile';
import { allow, compose, heard, panel, play, readWav, reopen, settled, silent, tool } from './tones';

const BASS = '@signalsandsorcery/bass-generator';
const PAD = '@signalsandsorcery/pad-generator';
const ARP = '@signalsandsorcery/arp-generator';
const ENSEMBLE = '@signalsandsorcery/ensemble-generator';

const EXPECTED_24_CATEGORIES = [
  '808s',
  'Atmospheres',
  'Basses',
  'Bells',
  'Brass',
  'Drones',
  'FX',
  'Guitars',
  'Hats',
  'Keys',
  'Kicks',
  'Mallets',
  'Organs',
  'Pads',
  'Percussion',
  'Pianos',
  'Plucks',
  'Rhythms',
  'Snares',
  'Soundscapes',
  'Strings',
  'Synths',
  'Vocals',
  'Winds',
];

type FileDigest = { rel: string; size: number; mtimeMs: number };

function snapshotTree(rootDir: string): FileDigest[] {
  const out: FileDigest[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const st = statSync(full);
      out.push({
        rel: path.relative(rootDir, full),
        size: st.isDirectory() ? 0 : st.size,
        mtimeMs: Math.round(st.mtimeMs),
      });
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(rootDir);
  out.sort((a, b) => a.rel.localeCompare(b.rel));
  return out;
}

function measureWav(wavPath: string): { rmsDb: number; peakDb: number; nonFinite: number; frames: number } {
  const { left } = readWav(wavPath);
  let sumSq = 0;
  let peak = 0;
  let nonFinite = 0;
  for (let i = 0; i < left.length; i++) {
    const v = left[i]!;
    if (!Number.isFinite(v)) {
      nonFinite += 1;
      continue;
    }
    sumSq += v * v;
    const a = Math.abs(v);
    if (a > peak) peak = a;
  }
  const rms = left.length > 0 ? Math.sqrt(sumSq / left.length) : 0;
  return {
    rmsDb: 20 * Math.log10(Math.max(1e-9, rms)),
    peakDb: 20 * Math.log10(Math.max(1e-9, peak)),
    nonFinite,
    frames: left.length,
  };
}

async function rawStateSha(page: Page, plugin: string, sceneId: string, trackId: string): Promise<string> {
  const raw = (await panel(page, plugin, sceneId, 'getRawPluginState', trackId, 0)) as string | null;
  expect(typeof raw).toBe('string');
  expect(raw!.length).toBeGreaterThan(20);
  return sha256HexSync(base64ToUint8Array(raw!));
}

test.describe('Profile 1 — Built-in Simulacrum default synth in a zero-VST3 desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated zero-VST3 native runner required');
  test.setTimeout(240_000);

  test('new tracks across panels load Simulacrum with 24 unsplit categories, random/similar shuffle, prefs/CRUD, reopen durability, and .sasplay preset fidelity', async ({
    page,
    electronApp,
  }, info) => {
    await allow(electronApp);
    const { sceneId } = await compose(page, (name) => info.outputPath(name), []);

    // 1. Verify full 3,369 catalog & exact 24 unsplit categories (zero -Hi / -Low / -Mid suffixes)
    const catalog = await tool(page, 'dsl_list_presets', { limit: 20 });
    const categories = catalog.categories as string[];
    expect(categories).toEqual(EXPECTED_24_CATEGORIES);
    expect(categories.some((c) => /-(Hi|Low|Mid)$/i.test(c))).toBe(false);
    expect(catalog.total).toBe(3369);

    // 2. Create tracks across Synth, Bass, Pad, Arp, and Ensemble panels on a zero-VST3 profile
    const created: Array<{ plugin: string; id: string; role: string; pitch: number }> = [];
    for (const [plugin, name, role, pitch] of [
      [SYNTH, 'Lead', 'lead', 84], // High register C6 — must still never attach -Hi!
      [BASS, 'Sub', 'bass', 28],   // Low register E1 — must still never attach -Low!
      [PAD, 'WarmPad', 'pads', 60],
      [ARP, 'PulseArp', 'arp', 72],
      [ENSEMBLE, 'Strings', 'strings', 64],
    ] as const) {
      const tr = (await panel(page, plugin, sceneId, 'createTrack', { name, role, loadSynth: true })) as {
        id: string;
        instrumentPluginId: string | null;
      };
      expect(tr.instrumentPluginId, `${name} uses built-in default`).toBeNull();
      const inst = await panel(page, plugin, sceneId, 'getTrackInstrument', tr.id);
      expect(inst, `${name} getTrackInstrument is null for built-in Simulacrum`).toBeNull();
      const chain = (await panel(page, plugin, sceneId, 'getTrackPlugins', tr.id)) as Array<{
        name: string;
        enabled: boolean;
      }>;
      expect(chain[0]).toMatchObject({ name: 'Simulacrum', enabled: true });

      await panel(page, plugin, sceneId, 'writeMidiClip', tr.id, {
        notes: [
          { pitch, startBeat: 0, durationBeats: 3.5, velocity: 100 },
          { pitch: pitch + 4, startBeat: 4, durationBeats: 3.5, velocity: 96 },
        ],
      });
      created.push({ plugin, id: tr.id, role, pitch });
    }

    // 3. Random & Similar shuffle across low and high MIDI registers — zero -Hi/-Low suffix badges
    const lead = created[0]!;
    const sub = created[1]!;
    const randLead = (await panel(page, lead.plugin, sceneId, 'shufflePreset', lead.id, [], {
      mode: 'random',
    })) as { presetName: string; presetCategory: string };
    expect(EXPECTED_24_CATEGORIES).toContain(randLead.presetCategory);
    expect(randLead.presetName).not.toMatch(/-(Hi|Low|Mid)\)/i);

    const simLead1 = (await panel(page, lead.plugin, sceneId, 'shufflePreset', lead.id, [randLead.presetName], {
      mode: 'similar',
    })) as { presetName: string; presetCategory: string };
    expect(EXPECTED_24_CATEGORIES).toContain(simLead1.presetCategory);
    expect(simLead1.presetName).not.toBe(randLead.presetName);
    expect(simLead1.presetName).not.toMatch(/-(Hi|Low|Mid)\)/i);

    const randSub = (await panel(page, sub.plugin, sceneId, 'shufflePreset', sub.id, [], {
      mode: 'random',
    })) as { presetName: string; presetCategory: string };
    expect(EXPECTED_24_CATEGORIES).toContain(randSub.presetCategory);
    expect(randSub.presetName).not.toMatch(/-(Hi|Low|Mid)\)/i);

    // Headless tool shuffle (`mode: 'similar'`) & deliberate `dsl_set_preset`
    const listedGuitars = (
      (await tool(page, 'dsl_list_presets', { category: 'Guitars', limit: 5 })).presets as Array<{
        id: string;
        name: string;
        category: string;
      }>
    );
    expect(listedGuitars.length).toBeGreaterThan(0);
    const chosenPreset = listedGuitars[0]!;
    const applied = await settled(page, 'dsl_set_preset', {
      track: lead.id,
      preset: chosenPreset.id,
    });
    expect(applied).toMatchObject({
      trackId: lead.id,
      presetId: chosenPreset.id,
      presetCategory: 'Guitars',
    });

    const toolSimilar = await settled(page, 'dsl_shuffle_preset', {
      track: sub.id,
      mode: 'similar',
    });
    expect(EXPECTED_24_CATEGORIES).toContain(toolSimilar.presetCategory);

    // 4. Cross-project Favorites, Hide from Shuffle, Reset Hidden & User Preset CRUD
    const favToggle = await tool(page, 'dsl_preset_prefs', {
      action: 'toggle_favorite',
      presetId: chosenPreset.id,
    });
    expect(favToggle.favorites as string[]).toContain(chosenPreset.id);
    const favList = await tool(page, 'dsl_list_presets', { favoritesOnly: true });
    expect((favList.presets as Array<{ id: string }>).map((p) => p.id)).toContain(chosenPreset.id);

    const hideToggle = await tool(page, 'dsl_preset_prefs', {
      action: 'toggle_hidden',
      presetId: chosenPreset.id,
    });
    expect(hideToggle.hiddenCount).toBe(1);
    const resetHidden = await tool(page, 'dsl_preset_prefs', { action: 'reset_hidden' });
    expect(resetHidden.hiddenCount).toBe(0);

    const savedUser = await tool(page, 'dsl_preset_prefs', {
      action: 'save_user_preset',
      name: 'My Arcane Pluck',
      sourcePresetId: chosenPreset.id,
      category: 'Plucks',
    });
    const userId = (savedUser.updated as { id: string }).id;
    expect(userId.startsWith('user-preset:')).toBe(true);

    const renamedUser = await tool(page, 'dsl_preset_prefs', {
      action: 'rename_user_preset',
      presetId: userId,
      name: 'My Renamed Pluck',
    });
    expect((renamedUser.updated as { name: string }).name).toBe('My Renamed Pluck');

    const userOnlyList = await tool(page, 'dsl_list_presets', { userOnly: true });
    expect((userOnlyList.presets as Array<{ id: string; name: string }>)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: userId, name: 'My Renamed Pluck' })]),
    );

    await settled(page, 'dsl_set_preset', { track: lead.id, preset: userId });
    const shaBeforeReopen = await rawStateSha(page, lead.plugin, sceneId, lead.id);

    await tool(page, 'dsl_preset_prefs', { action: 'delete_user_preset', presetId: userId });
    await tool(page, 'dsl_preset_prefs', { action: 'set_favorite', presetId: chosenPreset.id, value: false });

    // Also verify renderer bridge `window.__sasPresetPrefs` is live in Desktop mode and resolves preset IDs by SHA-256
    const leadRawB64 = (await panel(page, lead.plugin, sceneId, 'getRawPluginState', lead.id, 0)) as string;
    const bridgeCheck = await page.evaluate((rawState) => {
      const prefs = (
        window as unknown as {
          __sasPresetPrefs?: {
            isFavoriteDescriptor?: (d: unknown) => boolean;
            extractPresetId?: (d: unknown) => string | null;
          };
        }
      ).__sasPresetPrefs;
      return {
        installed: typeof prefs?.isFavoriteDescriptor === 'function' && typeof prefs?.extractPresetId === 'function',
        extractedId: prefs?.extractPresetId?.({ state: rawState, stateType: 'raw' }) ?? null,
      };
    }, leadRawB64);
    expect(bridgeCheck.installed).toBe(true);
    expect(bridgeCheck.extractedId).toBe(chosenPreset.id);

    // 5. Render audio & live dummy-device playback — non-silent, 0 NaN/Inf
    const preview = (await tool(page, 'sas_render_preview', {
      sceneId,
      refresh: true,
      nonce: Math.random(),
    })) as { audio: { url: string } };
    const metricsBefore = measureWav(fileURLToPath(preview.audio.url));
    expect(metricsBefore.nonFinite).toBe(0);
    expect(metricsBefore.rmsDb).toBeGreaterThan(-45);

    await play(page);
    const liveLevel = await heard(page);
    expect(liveLevel.level, 'Simulacrum tracks are heard on Desktop playback').toBeGreaterThan(-45);
    await play(page);
    await silent(page, 'silent after Stop');

    // 6. Save, close, and reopen `.sasproject` — patch SHA-256 and rendered audio persist
    await reopen(page, sceneId);
    const shaAfterReopen = await rawStateSha(page, lead.plugin, sceneId, lead.id);
    expect(shaAfterReopen).toBe(shaBeforeReopen);

    const previewAfter = (await tool(page, 'sas_render_preview', {
      sceneId,
      refresh: true,
      nonce: Math.random(),
    })) as { audio: { url: string } };
    const metricsAfter = measureWav(fileURLToPath(previewAfter.audio.url));
    expect(metricsAfter.nonFinite).toBe(0);
    expect(Math.abs(metricsAfter.rmsDb - metricsBefore.rmsDb)).toBeLessThan(0.5);

    // 7. Import a Web `.sasplay` carrying an explicit `simulacrum:sim_<16-hex>` presetId — exact patch preserved!
    const sasplayTarget = listedGuitars[1] ?? chosenPreset;
    const sasplayPath = info.outputPath('WebSimulacrumSong.sasplay');
    writeFileSync(
      sasplayPath,
      buildSasplayZip({
        projectId: 'web-sim-1',
        projectName: 'Web Simulacrum Song',
        bpm: 118,
        activeSceneId: 'main',
        scenes: [{ id: 'main', name: 'Main', bars: 2, timeSignature: '4/4', contractPrompt: 'warm guitar groove' }],
        tracks: [
          {
            id: 'WebGuitar',
            pluginId: SYNTH,
            sceneId: 'main',
            name: 'WebGuitar',
            role: 'lead',
            contentType: 'midi',
            volume: 0.8,
            pan: 0,
            muted: false,
            soloed: false,
            midiClip: {
              notes: [
                { pitch: 60, startBeat: 0, durationBeats: 2, velocity: 100 },
                { pitch: 64, startBeat: 2, durationBeats: 2, velocity: 95 },
              ],
            },
            meta: { presetId: sasplayTarget.id },
          },
        ],
      } as never).bytes,
    );

    const imported = await tool(page, 'project_open', { path: sasplayPath });
    expect(imported).toMatchObject({ outcome: 'imported', kind: 'core' });
    const importedProj = (
      await page.evaluate(() =>
        (
          window as unknown as {
            electronAPI: {
              projectBinding: {
                getCurrentProject(): Promise<{ project: { active_scene_id: string } }>;
              };
            };
          }
        ).electronAPI.projectBinding.getCurrentProject(),
      )
    ).project;
    const importedTracks = (await panel(
      page,
      SYNTH,
      importedProj.active_scene_id,
      'getPluginTracks',
    )) as Array<{ id: string; name: string; instrumentPluginId?: string | null }>;
    expect(importedTracks).toHaveLength(1);
    expect(importedTracks[0]!.instrumentPluginId ?? null).toBeNull();

    const patchFile = path.resolve(
      __dirname,
      '../../resources/presets/Simulacrum/patches',
      `${sasplayTarget.id.replace(/^simulacrum:/, '')}.json`,
    );
    const expectedSha = sha256HexSync(readFileSync(patchFile));
    const importedSha = await rawStateSha(page, SYNTH, importedProj.active_scene_id, importedTracks[0]!.id);
    expect(importedSha).toBe(expectedSha);

    const importedPreview = (await tool(page, 'sas_render_preview', {
      sceneId: importedProj.active_scene_id,
      refresh: true,
      nonce: Math.random(),
    })) as { audio: { url: string } };
    const importedMetrics = measureWav(fileURLToPath(importedPreview.audio.url));
    expect(importedMetrics.nonFinite).toBe(0);
    expect(importedMetrics.rmsDb).toBeGreaterThan(-45);
  });
});

test.describe('Profile 2 — Option A external Surge XT.vst3 coexistence & ported album qualification', () => {
  test.skip(!isolatedWithPlugins, 'Dedicated isolated native runner with plug-in scan required');
  test.setTimeout(300_000);

  test('new tracks default to Simulacrum while external Surge XT.vst3 and ported album projects load and play their saved patches unmodified', async ({
    page,
    electronApp,
  }, info) => {
    await allow(electronApp);
    const { sceneId } = await compose(page, (file) => info.outputPath(file), []);

    // Wait for VST3 scan to complete; check whether Surge XT.vst3 is installed on this host
    let surgeFound: string | undefined;
    await expect
      .poll(
        async () => {
          const found = (await tool(page, 'list_instruments', { nonce: Math.random() }))
            .instruments as Array<{ name: string }>;
          surgeFound = found.map((one) => one.name).find((one) => one === 'Surge XT');
          return found.length >= 0 && (surgeFound !== undefined || found.length > 0);
        },
        { timeout: 90_000 },
      )
      .toBe(true);

    // A newly created track STILL defaults to built-in Simulacrum even when Surge XT.vst3 is scanned!
    const simTrack = (await panel(page, SYNTH, sceneId, 'createTrack', {
      name: 'NewSimulacrum',
      role: 'lead',
      loadSynth: true,
    })) as { id: string; instrumentPluginId: string | null };
    expect(simTrack.instrumentPluginId).toBeNull();
    expect(await panel(page, SYNTH, sceneId, 'getTrackInstrument', simTrack.id)).toBeNull();
    await panel(page, SYNTH, sceneId, 'writeMidiClip', simTrack.id, {
      notes: Array.from({ length: 16 }, (_, startBeat) => ({
        pitch: 64,
        startBeat,
        durationBeats: 0.9,
        velocity: 100,
      })),
    });

    if (surgeFound) {
      // Create a second track and explicitly load external Surge XT.vst3 alongside Simulacrum
      const surgeTrack = (await panel(page, SYNTH, sceneId, 'createTrack', {
        name: 'SavedSurge',
        role: 'pads',
      })) as { id: string };
      await panel(page, SYNTH, sceneId, 'loadSynthPlugin', surgeTrack.id, 'Surge XT');
      await panel(page, SYNTH, sceneId, 'writeMidiClip', surgeTrack.id, {
        notes: Array.from({ length: 16 }, (_, startBeat) => ({
          pitch: 60,
          startBeat,
          durationBeats: 0.9,
          velocity: 100,
        })),
      });

      const surgeDesc = (await panel(page, SYNTH, sceneId, 'getTrackInstrument', surgeTrack.id)) as {
        name: string;
        missing?: boolean;
      } | null;
      expect(surgeDesc).toMatchObject({ name: 'Surge XT' });
      expect(surgeDesc?.missing).not.toBe(true);

      // Option A: shufflePreset refuses external Surge XT.vst3 cleanly
      const shuffleReply = await page.evaluate(
        ([p, s, id]) =>
          (
            window as unknown as {
              electronAPI: {
                pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId: string): Promise<unknown> };
              };
            }
          ).electronAPI.pluginHost.invoke(p, 'shufflePreset', [id], s),
        [SYNTH, sceneId, surgeTrack.id] as const,
      );
      expect(JSON.stringify(shuffleReply)).toContain('INCOMPATIBLE');

      // Option A: duplicateTrack on external Surge XT.vst3 keeps Surge XT and its state untouched
      const surgeCopy = (await panel(page, SYNTH, sceneId, 'duplicateTrack', surgeTrack.id)) as {
        id: string;
        instrumentName: string | null;
      };
      expect(surgeCopy.instrumentName).toBe('Surge XT');

      // Both Simulacrum + Surge XT play together cleanly and survive save/close/reopen
      await play(page);
      const bothHeard = await heard(page);
      expect(bothHeard.level).toBeGreaterThan(-40);
      await play(page);
      await silent(page);

      await reopen(page, sceneId);
      const reopenedSurgeDesc = (await panel(page, SYNTH, sceneId, 'getTrackInstrument', surgeTrack.id)) as {
        name: string;
      } | null;
      expect(reopenedSurgeDesc).toMatchObject({ name: 'Surge XT' });
      expect(await panel(page, SYNTH, sceneId, 'getTrackInstrument', simTrack.id)).toBeNull();
    }

    // Optional ported-album open & playback verification on scratch copies when SAS_PORTED_ALBUM_DIR is set
    const albumDir = process.env.SAS_PORTED_ALBUM_DIR;
    if (albumDir && existsSync(albumDir)) {
      const beforeTree = snapshotTree(albumDir);
      for (const songName of ['sci-trance.sasproject', 'beyond92.sasproject', 'assyd.sasproject']) {
        const srcSong = path.join(albumDir, songName);
        if (!existsSync(srcSong)) continue;
        const scratchSong = info.outputPath(`scratch-${songName}`);
        cpSync(srcSong, scratchSong, { recursive: true });

        await tool(page, 'project_open', { path: scratchSong });
        const openedProj = (
          await page.evaluate(() =>
            (
              window as unknown as {
                electronAPI: {
                  projectBinding: {
                    getCurrentProject(): Promise<{
                      project: { active_scene_id: string | null; scenes: Array<{ id: string; displayName: string }> };
                    }>;
                  };
                };
              }
            ).electronAPI.projectBinding.getCurrentProject(),
          )
        ).project;
        const targetSceneId =
          (songName === 'sci-trance.sasproject'
            ? openedProj.scenes.find((s) => s.displayName?.includes('16 bars'))?.id
            : undefined) ??
          openedProj.active_scene_id ??
          openedProj.scenes[0]!.id;
        await tool(page, 'scene_activate', { sceneId: targetSceneId });

        if (songName === 'sci-trance.sasproject') {
          // sci-trance has 4 live Surge XT tracks (`abcdef019182faeb566d624153675854`): all 4 must remain Surge XT!
          const synthTracks = (await panel(page, SYNTH, targetSceneId, 'getPluginTracks')) as Array<{
            id: string;
            name: string;
            instrumentName?: string | null;
          }>;
          const surgeRows = synthTracks.filter((t) => t.instrumentName === 'Surge XT');
          expect(surgeRows.length).toBeGreaterThanOrEqual(4);
        }

        // Render the opened album scene as-is: non-silent, 0 NaN/Inf
        const albumPreview = (await tool(page, 'sas_render_preview', {
          sceneId: targetSceneId,
          refresh: true,
          nonce: Math.random(),
        })) as { audio: { url: string } };
        const albumMetrics = measureWav(fileURLToPath(albumPreview.audio.url));
        expect(albumMetrics.nonFinite, `${songName} has 0 non-finite samples`).toBe(0);
        expect(albumMetrics.rmsDb, `${songName} plays back non-silently`).toBeGreaterThan(-55);

        // Add a brand-new Simulacrum track alongside the ported album tracks in the scratch copy!
        const addedSim = (await panel(page, SYNTH, targetSceneId, 'createTrack', {
          name: 'AddedSimulacrum',
          role: 'lead',
          loadSynth: true,
        })) as { id: string; instrumentPluginId: string | null };
        expect(addedSim.instrumentPluginId).toBeNull();
        await panel(page, SYNTH, targetSceneId, 'writeMidiClip', addedSim.id, {
          notes: [{ pitch: 67, startBeat: 0, durationBeats: 4, velocity: 100 }],
        });
        const addedTrackPreview = (await tool(page, 'sas_render_preview', {
          trackId: addedSim.id,
          refresh: true,
          nonce: Math.random(),
        })) as { audio: { url: string } };
        const addedMetrics = measureWav(fileURLToPath(addedTrackPreview.audio.url));
        expect(addedMetrics.nonFinite).toBe(0);
        expect(addedMetrics.rmsDb, `${songName} new Simulacrum track renders cleanly`).toBeGreaterThan(-45);

        await tool(page, 'project_close', {});
      }
      const afterTree = snapshotTree(albumDir);
      expect(afterTree, 'source album directory is 100% untouched (path, size, mtime)').toEqual(beforeTree);
    }
  });
});
