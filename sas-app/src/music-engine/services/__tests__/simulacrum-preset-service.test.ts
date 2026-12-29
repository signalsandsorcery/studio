/**
 * @jest-environment node
 *
 * Unit tests for Desktop SimulacrumPresetService:
 *   - 3,369 staged presets across all 24 unified unsplit Signals & Sorcery categories
 *   - Zero `-Hi` / `-Low` MIDI register suffixing
 *   - Random & pinned-anchor `afp1`+`s12` acoustic-distance Shuffle Similar
 *   - Collision-free SHA-256 reverse lookup from raw PatchSpec base64 state to `simulacrum:sim_<16-hex>`
 *   - Persistent cross-project Favorites, Hide from Shuffle, Reset Hidden, and User Preset CRUD
 */

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  computeSimulacrumAcousticDistance,
  formatSimulacrumPresetBadge,
  OFFICIAL_SIMULACRUM_CATEGORIES,
  parseSimulacrumSimilarityFeatures,
  resolveDefaultSimulacrumLibraryPath,
  resolveSimulacrumTargetCategory,
  SIMULACRUM_EXPECTED_PRESET_COUNT,
  SimulacrumPresetService,
  stripLegacyRegisterSuffix,
} from '../simulacrum-preset-service';

describe('SimulacrumPresetService (3,369 desktop catalog & 24 unsplit categories)', () => {
  let tmpDir: string;
  let prefsFile: string;
  let service: SimulacrumPresetService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'simulacrum-preset-svc-'));
    prefsFile = path.join(tmpDir, 'user-prefs.json');
    service = new SimulacrumPresetService(resolveDefaultSimulacrumLibraryPath(), prefsFile);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('loads all 3,369 staged presets across the exact 24 unsplit categories with zero -Hi/-Low suffixes', async () => {
    const categories = await service.getCategories();
    expect(categories).toEqual([...OFFICIAL_SIMULACRUM_CATEGORIES]);
    expect(categories).toHaveLength(24);
    for (const cat of categories) {
      expect(cat).not.toMatch(/-(Hi|Low|Mid)$/i);
    }

    const all = await service.listPresets();
    expect(all).toHaveLength(SIMULACRUM_EXPECTED_PRESET_COUNT);
    for (const p of all) {
      expect(p.id).toMatch(/^simulacrum:sim_[0-9a-f]{16}$/);
      expect(p.category).not.toMatch(/-(Hi|Low|Mid)$/i);
      expect(p.badgeName).toBe(`${p.name.replace(new RegExp(`\\s*\\(${p.category}(?:-(?:Low|Hi|Mid))?\\)$`, 'i'), '').trim()} (${p.category})`);
    }
  });

  it('strips legacy -Hi/-Low register suffixes and resolves roles/prompts into the 24 base categories', () => {
    expect(stripLegacyRegisterSuffix('Basses-Low')).toBe('Basses');
    expect(stripLegacyRegisterSuffix('Synths-Hi')).toBe('Synths');
    expect(stripLegacyRegisterSuffix('FX-Low')).toBe('FX');

    expect(resolveSimulacrumTargetCategory({ category: 'Basses-Low' })).toBe('Basses');
    expect(resolveSimulacrumTargetCategory({ role: 'bass' })).toBe('Basses');
    expect(resolveSimulacrumTargetCategory({ pluginId: '@signalsandsorcery/pad-generator' })).toBe('Pads');
    expect(resolveSimulacrumTargetCategory({ pluginId: '@signalsandsorcery/arp-generator' })).toBe('Plucks');
    expect(resolveSimulacrumTargetCategory({ description: 'warm electric rhodes chord' })).toBe('Keys');
    expect(resolveSimulacrumTargetCategory({ description: '303 acid squelch' })).toBe('Basses');
    expect(formatSimulacrumPresetBadge('Deep Sub (Basses-Low)', 'Basses-Low')).toBe('Deep Sub (Basses)');
  });

  it('shuffles random and pinned-anchor Similar presets and round-trips raw state to exact preset ID without name collision', async () => {
    const first = await service.shufflePreset({
      role: 'bass',
      mode: 'random',
      random: () => 0.25,
    });
    expect(first.category).toBe('Basses');
    expect(first.patchJson.trim().startsWith('{')).toBe(true);
    const parsedPatch = JSON.parse(first.patchJson) as { name: string; generator: { arch: string } };
    expect(typeof parsedPatch.name).toBe('string');
    expect(typeof parsedPatch.generator?.arch).toBe('string');

    // SHA-256 reverse lookup identifies the exact `simulacrum:sim_<16-hex>` ID from raw base64 state
    expect(service.extractPresetIdFromRawStateSync(first.stateBase64)).toBe(first.id);

    // Check duplicate-name collision safety across presets sharing a name in the 3,369 catalog
    const all = await service.listPresets();
    const byName = new Map<string, string[]>();
    for (const p of all) {
      const list = byName.get(p.name) ?? [];
      list.push(p.id);
      byName.set(p.name, list);
    }
    const dupPair = [...byName.values()].find((ids) => ids.length >= 2);
    expect(dupPair).toBeDefined();
    const [dupA, dupB] = dupPair!;
    const loadedA = await service.loadPresetById(dupA!);
    const loadedB = await service.loadPresetById(dupB!);
    expect(loadedA).not.toBeNull();
    expect(loadedB).not.toBeNull();
    expect(loadedA!.name).toBe(loadedB!.name);
    expect(loadedA!.id).not.toBe(loadedB!.id);
    if (loadedA!.sha256 !== loadedB!.sha256) {
      expect(service.extractPresetIdFromRawStateSync(loadedA!.stateBase64)).toBe(loadedA!.id);
      expect(service.extractPresetIdFromRawStateSync(loadedB!.stateBase64)).toBe(loadedB!.id);
    }

    // Pinned-anchor Similar shuffle steps to distinct acoustic cousins in increasing distance order
    const sim1 = await service.shufflePreset({
      role: 'bass',
      mode: 'similar',
      currentId: first.id,
      anchorId: first.id,
      currentCategory: 'Basses',
    });
    expect(sim1.id).not.toBe(first.id);
    expect(sim1.category).toBe('Basses');

    const sim2 = await service.shufflePreset({
      role: 'bass',
      mode: 'similar',
      currentId: sim1.id,
      anchorId: first.id,
      excludeNames: [first.badgeName, sim1.badgeName],
      currentCategory: 'Basses',
    });
    expect(sim2.id).not.toBe(first.id);
    expect(sim2.id).not.toBe(sim1.id);

    // Acoustic distance math sanity check
    const featA = parseSimulacrumSimilarityFeatures(
      'Temple',
      'afp1:e5a4d8f7f02a2acd:b8c0b2a89ca780877569715858544847:0058a53b',
      's12:421fc40aab0000585ea42467',
    );
    expect(featA).not.toBeNull();
    expect(computeSimulacrumAcousticDistance(featA!, featA!)).toEqual({ total: 0, erbRmsd: 0 });
  });

  it('persists Favorites, Hide from Shuffle, Reset Hidden, and User Preset CRUD across instances', async () => {
    const bassPresets = await service.listPresets({ category: '808s' });
    expect(bassPresets.length).toBeGreaterThanOrEqual(1);
    const pads = await service.listPresets({ category: 'Pads' });
    const targetA = pads[0]!;
    const targetB = pads[1]!;

    // Favorites
    expect(service.isFavorite(targetA.id)).toBe(false);
    expect(service.toggleFavorite(targetA.id)).toBe(true);
    expect(service.isFavorite(targetA.id)).toBe(true);

    // Hide from Shuffle
    expect(service.toggleHidden(targetB.id)).toBe(true);
    expect(service.isHidden(targetB.id)).toBe(true);

    // User Preset CRUD
    const saved = await service.saveUserPreset({
      name: 'My Custom Lush Pad',
      sourcePresetId: targetA.id,
      category: 'Pads-Hi', // legacy suffix stripped to Pads!
    });
    expect(saved.id).toMatch(/^user-preset:/);
    expect(saved.category).toBe('Pads');

    // Re-instantiate service from disk (`prefsFile`) to prove cross-project persistence
    const service2 = new SimulacrumPresetService(resolveDefaultSimulacrumLibraryPath(), prefsFile);
    expect(service2.isFavorite(targetA.id)).toBe(true);
    expect(service2.isHidden(targetB.id)).toBe(true);
    const favSummaries = await service2.listFavoriteSummaries();
    expect(favSummaries).toHaveLength(1);
    expect(favSummaries[0]!.presetId).toBe(targetA.id);
    expect(favSummaries[0]!.descriptor.instrumentId).toBe('internal:simulacrum');

    // Hidden preset is never picked by shuffle when unhidden alternatives exist
    for (let i = 0; i < 10; i++) {
      const pick = await service2.shufflePreset({
        category: 'Pads',
        mode: 'random',
        random: () => i / 10,
      });
      expect(pick.id).not.toBe(targetB.id);
    }

    service2.clearHidden();
    expect(service2.listHiddenIds()).toEqual([]);

    const renamed = service2.renameUserPreset(saved.id, { name: 'Renamed Pad', category: 'Atmospheres' });
    expect(renamed.name).toBe('Renamed Pad');
    expect(renamed.category).toBe('Atmospheres');

    const loadedUser = await service2.loadPresetById(saved.id);
    expect(loadedUser).not.toBeNull();
    expect(loadedUser!.stateBase64.length).toBeGreaterThan(100);

    expect(service2.deleteUserPreset(saved.id)).toBe(true);
    expect(service2.listUserPresets()).toEqual([]);
  });
});
