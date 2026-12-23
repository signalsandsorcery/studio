/**
 * The sounds a musician saves from a panel's tracks, kept in this browser for every project. The rules are Desktop's
 * (shared/plugin-presets.ts); here each preset is one entry of the browser's storage.
 */
import { PluginPresets, type PresetFiles } from '../../shared/plugin-presets';
import { PluginError, type PluginPresetInfo, type SavePluginPresetOptions } from '../../shared/types/plugin-sdk.types';
import { newBrowserEntityId } from '../../shared/utils/browser-ids';
import { storageErrorWords } from './browserStoredRecords';

const METHODS = new Set(['savePluginPreset', 'renamePluginPreset', 'deletePluginPreset']);

function entries(prefix: string): PresetFiles {
  return {
    where: (id) => `${prefix}${id}`,
    ids: () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? '').filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length)),
    read: (id) => localStorage.getItem(`${prefix}${id}`) ?? '',
    write: (id, text) => {
      try {
        localStorage.setItem(`${prefix}${id}`, text);
      } catch (error: unknown) {
        throw new PluginError('ENGINE_ERROR', storageErrorWords(error), { reason: 'PRESET_NOT_SAVED' });
      }
    },
    remove: (id) => {
      const there = localStorage.getItem(`${prefix}${id}`) !== null;
      localStorage.removeItem(`${prefix}${id}`);
      return there;
    },
  };
}

export class BrowserPluginPresets {
  private readonly panels = new Map<string, PluginPresets>();

  constructor(private readonly prefix: string, private readonly warn: (title: string, message: string) => void) {}

  handles(method: string): boolean { return METHODS.has(method); }

  list(pluginId: string, category?: string): PluginPresetInfo[] { return this.of(pluginId).getPresets(category); }

  async invoke(pluginId: string, method: string, args: readonly unknown[]): Promise<PluginPresetInfo | undefined> {
    const presets = this.of(pluginId);
    if (method === 'savePluginPreset') return presets.save(args[0] as SavePluginPresetOptions);
    if (method === 'renamePluginPreset') return presets.rename(String(args[0]), args[1] as string);
    if (!presets.delete(String(args[0]))) throw new PluginError('ENGINE_ERROR', 'That preset is no longer there.', { reason: 'PRESET_NOT_FOUND' });
    return undefined;
  }

  private of(pluginId: string): PluginPresets {
    const held = this.panels.get(pluginId);
    if (held) return held;
    const made = new PluginPresets(pluginId, entries(`${this.prefix}plugin-preset:${pluginId}:`),
      () => this.warn('A saved sound could not be read', 'It was skipped and left as it is.'), newBrowserEntityId);
    this.panels.set(pluginId, made);
    return made;
  }
}
