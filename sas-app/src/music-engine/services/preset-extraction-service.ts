/**
 * Service for extracting Surge preset categories from musical descriptions
 * Now supports dynamic category discovery from SAS_Preset_Map manifest
 */

import { OFFICIAL_PRESET_CATEGORIES } from '../constants/preset-categories';

export class PresetExtractionService {
  private mcpClient: any = null;
  private cachedCategories: string[] | null = null;
  private cacheTime: number = 0;
  private readonly CACHE_DURATION = 60000; // Cache categories for 1 minute

  /**
   * Set the MCP client for dynamic category discovery
   */
  setMcpClient(mcpClient: any): void {
    this.mcpClient = mcpClient;
  }

  /**
   * Get available categories - tries MCP first, falls back to hardcoded list
   */
  private async getAvailableCategoriesInternal(): Promise<string[]> {
    // Check cache first
    const now = Date.now();
    if (this.cachedCategories && (now - this.cacheTime) < this.CACHE_DURATION) {
      return this.cachedCategories;
    }

    // Try to fetch from MCP
    if (this.mcpClient) {
      try {
        console.log('[PresetExtractionService] Fetching categories from MCP...');
        const result = await this.mcpClient.callTool('dsl_get_preset_categories', {});

        if (result?.success && result.result?.[0]?.text) {
          const parsed = JSON.parse(result.result[0].text);
          if (parsed.success && parsed.changes?.categories) {
            const categories = parsed.changes.categories;
            console.log(`[PresetExtractionService] Got ${categories.length} categories from manifest`);
            this.cachedCategories = categories;
            this.cacheTime = now;
            return categories;
          }
        }
      } catch (error) {
        console.warn('[PresetExtractionService] Failed to fetch categories from MCP:', error);
      }
    }

    // Fallback to hardcoded list
    console.log('[PresetExtractionService] Using hardcoded category list as fallback');
    return [...OFFICIAL_PRESET_CATEGORIES];
  }

  /**
   * Extract a Surge preset category from a musical description
   * Uses keyword matching against the available category list.
   */
  async extractPresetCategory(description: string): Promise<string> {
    const categories = await this.getAvailableCategoriesInternal();
    return this.fallbackCategoryExtraction(description, categories);
  }

  /**
   * Category extraction using keyword matching
   */
  private fallbackCategoryExtraction(description: string, categories?: string[]): string {
    const availableCategories = categories || [...OFFICIAL_PRESET_CATEGORIES];
    const lower = description.toLowerCase();

    // Keyword mapping to categories
    // IMPORTANT: Order matters! More specific categories should come first
    const keywordMap: Record<string, string[]> = {
      // Specific drum categories (check these BEFORE general Percussion)
      'Kicks': ['kick', 'bass drum', 'bd'],
      'Snares': ['snare', 'sd'],
      'Hats': ['hat', 'hihat', 'hi-hat', 'hh'],

      // Other rhythmic
      'Percussion': ['drum', 'percussion', 'beat', 'rhythm', 'conga', 'bongo', 'shaker'],
      'Rhythms': ['rhythmic', 'groove'],

      // Melodic
      'Basses': ['bass', 'sub', 'low end', 'deep', 'rumble', '808'],
      'Brass': ['brass', 'trumpet', 'horn', 'trombone', 'tuba'],
      'Chords': ['chord', 'harmony', 'progression', 'stab', 'comping'],
      'Keys': ['keys', 'keyboard', 'rhodes', 'wurli', 'ep', 'electric piano'],
      'Organs': ['organ', 'hammond', 'b3'],
      'Pianos': ['piano', 'grand piano', 'upright piano', 'acoustic piano'],
      'Guitars': ['guitar', 'gtr'],
      'Strings': ['string', 'violin', 'cello', 'orchestra'],
      'Bells': ['bell', 'chime', 'glock'],
      'Mallets': ['mallet', 'marimba', 'vibraphone', 'xylophone'],
      'Plucks': ['pluck', 'pizzicato', 'staccato', 'sharp attack'],
      'Winds': ['wind', 'flute', 'oboe', 'clarinet', 'sax', 'woodwind'],
      'Vocals': ['vocal', 'voice', 'choir', 'vox'],

      // Synth categories
      'Synths': ['synth', 'synthesizer', 'poly', 'polyphonic', 'rich', 'full', 'sequence', 'sequenced', 'pattern', 'loop', 'arp', 'arpeggio', 'arpeggiated', 'lead', 'melody', 'solo', 'main', 'melodic'],

      // Atmospheric
      'Pads': ['pad', 'sustained', 'texture', 'wash'],
      'Atmospheres': ['atmosphere', 'atmospheric', 'cinematic'],
      'Soundscapes': ['soundscape', 'ambient texture'],
      'Drones': ['drone', 'continuous'],
      'FX': ['fx', 'effect', 'noise', 'sweep', 'riser', 'impact', 'transition']
    };

    // Check for keyword matches (only if category exists in available list)
    // Object.entries() preserves insertion order, so specific categories (Kicks, Snares, Hats)
    // will be checked BEFORE the general Percussion category
    for (const [category, keywords] of Object.entries(keywordMap)) {
      if (availableCategories.includes(category) && keywords.some(keyword => lower.includes(keyword))) {
        console.log(`[PresetExtractionService] Matched: ${category} for "${description}"`);
        return category;
      }
    }

    // Default fallback based on common use cases
    if (availableCategories.includes('Pads') && (lower.includes('haunting') || lower.includes('ethereal'))) {
      return 'Pads';
    }
    if (availableCategories.includes('Basses') && (lower.includes('groovy') || lower.includes('funky'))) {
      return 'Basses';
    }

    // Ultimate fallback - use first available category or Synths
    const fallback = availableCategories.includes('Synths') ? 'Synths' : availableCategories[0];
    console.log(`[PresetExtractionService] No match found, defaulting to ${fallback}`);
    return fallback;
  }

  /**
   * Get available preset categories (for UI or debugging)
   * Now returns dynamic categories from manifest when available
   */
  async getAvailableCategories(): Promise<string[]> {
    return await this.getAvailableCategoriesInternal();
  }
}

// Export singleton instance
export const presetExtractionService = new PresetExtractionService();
