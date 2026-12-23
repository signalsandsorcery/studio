/**
 * The presets a panel saves for its user. They belong to the panel, not to a project, and need none open.
 *
 * - A preset is found by its id, which is made here. The name is the user's own text and never becomes a place.
 * - A name is one preset per panel: saving it again replaces that preset, which keeps its id.
 * - A preset that cannot be read is skipped, never changed, and reported once; the others are still listed.
 */
import { PluginError, type PluginPresetInfo, type SavePluginPresetOptions } from './types/plugin-sdk.types';

/** Where presets are kept: one text for each. A `write` that fails leaves the text that was there. */
export interface PresetFiles {
  ids(): string[];
  read(id: string): string;
  write(id: string, text: string): void;
  /** Whether it was there. */
  remove(id: string): boolean;
  /** Its place, in the words of a notice. */
  where(id: string): string;
}

/** The format of the file. A newer one is skipped and reported, not guessed at. */
const VERSION = 1;

interface PresetFile {
  version: typeof VERSION;
  id: string;
  pluginId: string;
  name: string;
  category: string | null;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The preset a file holds; throws with the reason when it holds none. */
function parse(text: string, id: string): PresetFile {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw)) throw Error('it holds no preset');
  if (raw.version !== VERSION) throw Error(`its version is ${String(raw.version)}, this app reads ${VERSION}`);
  const { pluginId, name, category, data, createdAt, updatedAt } = raw;
  if (raw.id !== id || typeof pluginId !== 'string' || typeof name !== 'string' || (category !== null && typeof category !== 'string') || !isRecord(data)) {
    throw Error('a part of it is missing or damaged');
  }
  return { version: VERSION, id, pluginId, name, category, data, createdAt: String(createdAt), updatedAt: String(updatedAt) };
}

const infoOf = (p: PresetFile): PluginPresetInfo => ({ id: p.id, name: p.name, category: p.category, isBuiltIn: false, data: p.data });

/** One panel's saved presets, wherever they are kept. */
export class PluginPresets {
  /** The files already reported, so that a panel that lists often says it once. */
  private readonly reported = new Set<string>();

  constructor(
    private readonly pluginId: string,
    private readonly files: PresetFiles,
    private readonly notice: (file: string) => void,
    private readonly newId: () => string,
  ) {}

  /** This panel's presets by name, optionally of one category. */
  getPresets(category?: string): PluginPresetInfo[] {
    return this.read()
      .filter((p) => category === undefined || category === null || p.category === category)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(infoOf);
  }

  save(options: SavePluginPresetOptions): PluginPresetInfo {
    const { name, category = null, data } = isRecord(options) ? (options as SavePluginPresetOptions) : ({} as Partial<SavePluginPresetOptions>);
    if (typeof name !== 'string' || name.trim() === '') throw new PluginError('VALIDATION_ERROR', 'A preset needs a name.');
    if (category !== null && typeof category !== 'string') throw new PluginError('VALIDATION_ERROR', 'A preset\'s category must be text.');
    if (!isRecord(data)) throw new PluginError('VALIDATION_ERROR', 'A preset\'s data must be an object.');

    const old = this.read().find((p) => p.name === name);
    const now = new Date().toISOString();
    const id = old?.id ?? this.newId();
    let text: string;
    let kept: PresetFile;
    try {
      text = JSON.stringify({ version: VERSION, id, pluginId: this.pluginId, name, category, data, createdAt: old?.createdAt ?? now, updatedAt: now } satisfies PresetFile);
      // What the file will give back, so that the answer is what a later list answers.
      kept = parse(text, id);
    } catch (err: unknown) {
      throw new PluginError('VALIDATION_ERROR', `The preset's data cannot be saved as JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.files.write(id, text);
    return infoOf(kept);
  }

  /** Another name for the preset, which keeps its id, its data and its date. A name another one has is refused. */
  rename(id: string, name: string): PluginPresetInfo {
    if (typeof name !== 'string' || name.trim() === '') throw new PluginError('VALIDATION_ERROR', 'A preset needs a name.');
    const all = this.read();
    const old = all.find((p) => p.id === id);
    if (!old) throw new PluginError('ENGINE_ERROR', 'That preset is no longer there.', { reason: 'PRESET_NOT_FOUND' });
    if (all.some((p) => p.name === name && p.id !== id)) throw new PluginError('VALIDATION_ERROR', `"${name}" is already the name of another preset.`, { reason: 'NAME_TAKEN' });
    const renamed: PresetFile = { ...old, name, updatedAt: new Date().toISOString() };
    this.files.write(id, JSON.stringify(renamed));
    return infoOf(renamed);
  }

  /** Whether the preset was there. The id is looked up among this panel's presets, never made into a path. */
  delete(id: string): boolean {
    const found = this.read().find((p) => p.id === id);
    if (!found) return false;
    try {
      return this.files.remove(found.id);
    } catch (err: unknown) {
      throw new PluginError('ENGINE_ERROR', `The preset "${found.name}" could not be deleted: ${err instanceof Error ? err.message : String(err)}`, { reason: 'PRESET_NOT_DELETED' });
    }
  }

  private read(): PresetFile[] {
    return this.files.ids().flatMap((id) => {
      try {
        const preset = parse(this.files.read(id), id);
        // Two panels can share a place; each sees its own presets only.
        return preset.pluginId === this.pluginId ? [preset] : [];
      } catch (err: unknown) {
        this.report(this.files.where(id), err);
        return [];
      }
    });
  }

  private report(file: string, err: unknown): void {
    if (this.reported.has(file)) return;
    this.reported.add(file);
    console.warn(`[PluginPresets:${this.pluginId}] skipped ${file}: ${err instanceof Error ? err.message : String(err)}`);
    try {
      this.notice(file);
    } catch (e: unknown) {
      console.warn(`[PluginPresets:${this.pluginId}] the notice was not shown: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
