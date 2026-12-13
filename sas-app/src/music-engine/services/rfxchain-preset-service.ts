/**
 * RfxChain Preset Service
 * Maps preset categories to RfxChain files and loads them
 */

import {
  OFFICIAL_PRESET_CATEGORIES,
  fuzzyMatchPresetCategory,
  getPresetCategoryPath,
} from '../constants/preset-categories';

export class RfxChainPresetService {
  /**
   * Note: This service delegates all preset selection to MCP tools.
   * Presets are dynamically discovered from SAS_Preset_Map manifest.json files.
   * No hardcoded preset paths - everything comes from the manifest!
   */

  /**
   * Get all available categories
   */
  getAvailableCategories(): string[] {
    return [...OFFICIAL_PRESET_CATEGORIES];
  }

  /**
   * Check if RfxChain files are properly set up
   * Note: This method cannot verify file existence in renderer process
   */
  async verifySetup(): Promise<{ valid: boolean; missing: string[] }> {
    // In renderer process, we can't check file existence
    // Return success and rely on the MCP tool to handle missing files
    console.log('[RfxChainPresetService] Setup verification skipped in renderer process');

    return {
      valid: true,
      missing: []
    };
  }

  /**
   * Load a random RfxChain for a track using the MCP client
   * @param trackIdentifier - Can be track index, track name, or track GUID
   * @param category - The category to select from
   * @param currentPreset - Current preset name to exclude from selection (optional)
   * @param clearExisting - Clear existing FX before loading (default: true)
   */
  async loadRandomRfxChainForCategory(
    mcpClient: any,
    trackIdentifier: number | string,
    category: string,
    currentPreset?: string,
    clearExisting: boolean = true
  ): Promise<{ success: boolean; error?: string; chainPath?: string; presetName?: string }> {
    console.warn(`[RfxChainPresetService] 🔀 loadRandomRfxChainForCategory CALLED`);
    console.warn(`[RfxChainPresetService] Parameters:`, {
      trackIdentifier,
      category,
      currentPreset,
      clearExisting,
      mcpClientExists: !!mcpClient
    });

    try {
      // Use fuzzy matching to normalize category to official category
      const matchedCategory = fuzzyMatchPresetCategory(category);

      if (!matchedCategory) {
        console.error(`[RfxChainPresetService] No match found for category: ${category}`);
        return {
          success: false,
          error: `No match found for category: ${category}`
        };
      }

      console.warn(`[RfxChainPresetService] Input category: "${category}"`);
      console.warn(`[RfxChainPresetService] Matched to official category: "${matchedCategory}"`);

      // Get the directory path for this category
      const categoryDirPath = getPresetCategoryPath(matchedCategory);
      console.warn(`[RfxChainPresetService] Category directory: ${categoryDirPath}`);

      // Call the random selection tool
      const randomResult = await mcpClient.callTool('dsl_get_random_fx_chain', {
        categoryPath: categoryDirPath,
        excludePreset: currentPreset
      });

      console.warn(`[RfxChainPresetService] Random selection result:`, randomResult);

      // Parse the result
      let parsedResult = null;
      if (randomResult?.result && Array.isArray(randomResult.result) && randomResult.result.length > 0) {
        const textContent = randomResult.result[0]?.text;
        if (textContent) {
          parsedResult = JSON.parse(textContent);
          console.warn(`[RfxChainPresetService] Parsed random result:`, parsedResult);
        }
      }

      if (!randomResult?.success || !parsedResult?.success) {
        console.error(`[RfxChainPresetService] Failed to get random preset`);
        return {
          success: false,
          error: parsedResult?.error || 'Failed to select random preset'
        };
      }

      const selectedPath = parsedResult.changes.filePath;
      const presetName = parsedResult.changes.presetName;
      console.warn(`[RfxChainPresetService] Selected preset: ${presetName} at ${selectedPath}`);

      // Now load the selected RfxChain
      const loadResult = await mcpClient.callTool('dsl_load_fx_chain', {
        track: trackIdentifier,
        chainPath: selectedPath,
        clearExisting: clearExisting
      });

      console.warn(`[RfxChainPresetService] Load result:`, loadResult);

      // Parse the load result
      let loadParsedResult = null;
      if (loadResult?.result && Array.isArray(loadResult.result) && loadResult.result.length > 0) {
        const textContent = loadResult.result[0]?.text;
        if (textContent) {
          loadParsedResult = JSON.parse(textContent);
          console.warn(`[RfxChainPresetService] Parsed load result:`, loadParsedResult);
        }
      }

      if (loadResult?.success && loadParsedResult?.success) {
        console.log(`[RfxChainPresetService] ✅ Successfully loaded random RfxChain: ${presetName}`);
        return {
          success: true,
          chainPath: selectedPath,
          presetName: presetName
        };
      } else {
        console.error(`[RfxChainPresetService] ❌ Failed to load RfxChain`);
        return {
          success: false,
          error: loadParsedResult?.message || loadParsedResult?.error || loadResult?.error || 'Failed to load RfxChain'
        };
      }
    } catch (error) {
      console.error(`[RfxChainPresetService] Error loading random RfxChain:`, error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  /**
   * Load an RfxChain for a track using the MCP client
   * Dynamically selects a preset from the category using the manifest
   *
   * @param trackIdentifier - Can be track index, track name, or track GUID
   * @param category - The category to select from
   * @param clearExisting - Clear existing FX before loading (default: true)
   */
  async loadRfxChainForCategory(
    mcpClient: any,
    trackIdentifier: number | string,
    category: string,
    clearExisting: boolean = true
  ): Promise<{ success: boolean; error?: string; chainPath?: string; presetName?: string }> {
    console.warn(`[RfxChainPresetService] *** loadRfxChainForCategory CALLED ***`);
    console.warn(`[RfxChainPresetService] Parameters:`, {
      trackIdentifier,
      category,
      clearExisting,
      mcpClientExists: !!mcpClient
    });

    // Delegate to loadRandomRfxChainForCategory without exclusion
    // This ensures all preset selection uses the manifest.json files
    return this.loadRandomRfxChainForCategory(
      mcpClient,
      trackIdentifier,
      category,
      undefined, // No exclusion - just pick any preset from the category
      clearExisting
    );
  }
}

// Export singleton instance
export const rfxChainPresetService = new RfxChainPresetService();

// Also export as default for ES module compatibility
export default rfxChainPresetService;