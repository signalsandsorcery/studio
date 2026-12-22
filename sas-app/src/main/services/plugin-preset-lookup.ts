/**
 * The preset lookups a plugin gets from its host (getRandomPreset, getPresetByName), on the app's Surge XT library.
 *
 * The library files most categories by register ("Basses-Hi", "Basses-Low"), while getPresetCategories offers "Basses".
 * Both forms work here; the answer names the library's own category. `null` means that nothing matches. A library that
 * is missing or damaged is refused with a reason, so that it never looks like an empty category.
 */
import { PluginError, type PluginPresetData } from '../../shared/types/plugin-sdk.types';

export interface PresetLibrary {
  getCategories(): Promise<string[]>;
  getPresetsForCategory(category: string): Promise<string[]>;
  getPreset(category: string, name: string): Promise<PluginPresetData | null>;
}

async function entriesOf(library: PresetLibrary, category: string): Promise<Array<{ category: string; name: string }>> {
  let all: string[];
  try {
    all = await library.getCategories();
  } catch {
    throw new PluginError('ENGINE_ERROR', 'The Surge XT preset library is not installed. Restart Studio to install it.', {
      reason: 'PRESETS_NOT_INSTALLED',
    });
  }
  const asked = category.trim().toLowerCase();
  const exact = all.filter((c) => c.toLowerCase() === asked);
  const matches = exact.length > 0 ? exact : all.filter((c) => /^(.+)-(hi|low?|mid)$/i.exec(c)?.[1].toLowerCase() === asked);
  const names = await Promise.all(matches.map((c) => library.getPresetsForCategory(c)));
  return matches.flatMap((c, i) => names[i].map((name) => ({ category: c, name })));
}

async function load(library: PresetLibrary, entry: { category: string; name: string }): Promise<PluginPresetData> {
  const preset = await library.getPreset(entry.category, entry.name);
  if (!preset) {
    throw new PluginError('ENGINE_ERROR', `The preset "${entry.name}" (${entry.category}) could not be read from the library.`, {
      reason: 'PRESET_UNREADABLE',
    });
  }
  return { name: preset.name, category: preset.category, state: preset.state };
}

/** Any preset of the category; every preset of it is as likely as the next, whatever its register. */
export async function randomPreset(library: PresetLibrary, category: string, random: () => number = Math.random): Promise<PluginPresetData | null> {
  const entries = await entriesOf(library, category);
  return entries.length === 0 ? null : load(library, entries[Math.floor(random() * entries.length)]);
}

/** The preset with exactly this name; when two registers have it, the first in the library's own order. */
export async function presetByName(library: PresetLibrary, category: string, name: string): Promise<PluginPresetData | null> {
  const entry = (await entriesOf(library, category)).find((e) => e.name === name);
  return entry ? load(library, entry) : null;
}
