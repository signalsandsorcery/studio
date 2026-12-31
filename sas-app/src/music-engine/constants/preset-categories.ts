/**
 * Official RfxChain Preset Categories
 *
 * This is the SINGLE SOURCE OF TRUTH for all preset categories.
 * These categories match the directory structure in:
 * <userData>/presets/SAS_Preset_Map/Synths/SurgeXT-{version}/
 *
 * IMPORTANT: Do NOT create separate category lists elsewhere.
 * All services should import and use OFFICIAL_PRESET_CATEGORIES.
 */

import * as path from 'path';
import { presetMapDir } from '../../shared/paths';

/**
 * Official preset categories from SAS_Preset_Map
 * This list is dynamically maintained to match the filesystem structure
 */
export const OFFICIAL_PRESET_CATEGORIES = [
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
  'Winds'
] as const;

/**
 * Type for preset categories (for TypeScript type safety)
 */
export type PresetCategory = typeof OFFICIAL_PRESET_CATEGORIES[number];

/**
 * Surge XT version identifier — SINGLE SOURCE OF TRUTH
 * All files that reference the Surge XT version should import this constant.
 * If Surge XT is upgraded, update ONLY this value.
 */
export const SURGE_XT_VERSION = 'v1_3_4';

/**
 * Surge XT directory name derived from version
 */
export const SURGE_XT_DIR = `SurgeXT-${SURGE_XT_VERSION}`;

/**
 * Base directory for RfxChain files: the preset map under userData (#591; shared/paths.ts presetMapDir). Resolved
 * when asked, never at import (userData depends on the environment the process runs in).
 */
export function presetBaseDir(): string {
  return path.join(presetMapDir(), 'Synths', SURGE_XT_DIR);
}

/**
 * Simple English pluralizer - handles most regular cases
 */
function pluralize(word: string): string {
  const lower = word.toLowerCase();

  // Irregular plurals
  const irregulars: Record<string, string> = {
    'bass': 'basses',
    'brass': 'brass', // Uncountable
  };

  if (irregulars[lower]) {
    // Preserve original casing pattern
    const result = irregulars[lower];
    return word[0] === word[0].toUpperCase()
      ? result.charAt(0).toUpperCase() + result.slice(1)
      : result;
  }

  // Regular plurals
  if (lower.endsWith('s') || lower.endsWith('x') || lower.endsWith('z') ||
      lower.endsWith('ch') || lower.endsWith('sh')) {
    return word + 'es';
  }

  if (lower.endsWith('y') && !'aeiou'.includes(lower[lower.length - 2])) {
    return word.slice(0, -1) + 'ies';
  }

  return word + 's';
}

/**
 * Simple English singularizer
 */
function singularize(word: string): string {
  const lower = word.toLowerCase();

  // Irregular singulars
  const irregulars: Record<string, string> = {
    'basses': 'bass',
  };

  if (irregulars[lower]) {
    const result = irregulars[lower];
    return word[0] === word[0].toUpperCase()
      ? result.charAt(0).toUpperCase() + result.slice(1)
      : result;
  }

  // Regular singulars
  if (lower.endsWith('ies')) {
    return word.slice(0, -3) + 'y';
  }

  if (lower.endsWith('es')) {
    return word.slice(0, -2);
  }

  if (lower.endsWith('s') && !lower.endsWith('ss')) {
    return word.slice(0, -1);
  }

  return word;
}

/**
 * Strip any legacy `-Hi` / `-Low` register suffix from a preset category name.
 */
export function stripPresetCategoryRegisterSuffix(category: string): string {
  return category.trim().replace(/-(hi|low)$/i, '');
}

/**
 * Fuzzy match a category string to a list of categories
 * Works with ANY list - not hardcoded to official categories
 *
 * @param input - Category string to match (e.g., "bass", "LEADS", "Pluck")
 * @param categories - List of valid categories to match against
 * @returns Matched category or null if no match found
 */
export function fuzzyMatchCategory(input: string, categories: readonly string[]): string | null {
  if (!input) return null;

  const cleanedInput = stripPresetCategoryRegisterSuffix(input);
  if (!cleanedInput) return null;
  const normalized = cleanedInput.toLowerCase();

  // 1. Try exact match first (case-insensitive)
  const exactMatch = categories.find(
    cat => cat.toLowerCase() === normalized
  );
  if (exactMatch) {
    return exactMatch;
  }

  // 2. Try singular/plural variations
  const singular = singularize(cleanedInput);
  const plural = pluralize(cleanedInput);

  for (const category of categories) {
    const catLower = category.toLowerCase();
    if (catLower === singular.toLowerCase() || catLower === plural.toLowerCase()) {
      return category;
    }
  }

  // 3. Try common aliases (music-specific)
  const aliases: Record<string, string[]> = {
    '808': ['808s'],
    'fx': ['FX', 'Effects'],
    'effect': ['FX', 'Effects'],
    'effects': ['FX', 'Effects'],
    'perc': ['Percussion', 'Rhythms'],
    'drum': ['Percussion', 'Drums', 'Rhythms'],
    'hihat': ['Hats', 'Hi-Hats'],
    'hi-hat': ['Hats', 'Hi-Hats'],
    'piano': ['Keys', 'Pianos'],
    'keyboard': ['Keys'],
    'ep': ['Keys'],
    'rhodes': ['Keys'],
    'chord': ['Chords'],
    'arpeggio': ['Synths'],
    'vox': ['Vocals', 'Voice'],
    'voice': ['Vocals'],
  };

  const possibleMatches = aliases[normalized];
  if (possibleMatches) {
    for (const match of possibleMatches) {
      const found = categories.find(cat => cat.toLowerCase() === match.toLowerCase());
      if (found) return found;
    }
  }

  // 4. Try partial matching (if input contains or is contained in a category)
  for (const category of categories) {
    const catLower = category.toLowerCase();
    if (normalized.includes(catLower) || catLower.includes(normalized)) {
      return category;
    }
  }

  // No match found
  return null;
}

/**
 * Fuzzy match to OFFICIAL preset categories (for backward compatibility)
 * @deprecated Use fuzzyMatchCategory with dynamic list instead
 */
export function fuzzyMatchPresetCategory(input: string): PresetCategory | null {
  return fuzzyMatchCategory(input, OFFICIAL_PRESET_CATEGORIES) as PresetCategory | null;
}

/**
 * Check if a string is a valid official preset category
 */
export function isValidPresetCategory(value: string): value is PresetCategory {
  return OFFICIAL_PRESET_CATEGORIES.includes(value as PresetCategory);
}

/**
 * Get the full directory path for a preset category
 * @param category - Official preset category
 * @returns Full path to category directory
 */
export function getPresetCategoryPath(category: PresetCategory): string {
  return path.join(presetBaseDir(), category);
}
