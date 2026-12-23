/**
 * The presets a panel saves for its user, on this computer: one JSON file per preset,
 * `<userData>/plugin-presets/<panel>/<id>.json`. They belong to the panel, not to a project, and need none open.
 *
 * - The file is named by the preset's id, which is made here. The name is the user's own text: it is kept inside the
 *   file and never becomes a path, whatever it holds.
 * - A name is one preset per panel: saving it again replaces that preset, which keeps its id.
 * - A save is whole or not at all: written beside the file, flushed, then renamed over it. When it fails (a full disk),
 *   the preset that was there is untouched.
 * - A file that cannot be read is skipped, never changed, and reported once; the others are still listed.
 */
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { DISK_SPACE_CODE, diskSpaceMessage } from '../../shared/disk-space-message';
import { PluginError, type PluginPresetInfo, type SavePluginPresetOptions } from '../../shared/types/plugin-sdk.types';

/** The format of the file. A newer one is skipped and reported, not guessed at. */
const VERSION = 1;
const PRESET_FILE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/;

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

const codeOf = (err: unknown): string => (isRecord(err) && typeof err.code === 'string' ? err.code : '');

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

function defaultRoot(): string {
  // Required late: tests and headless starts have no Electron.
  const { app } = require('electron') as typeof import('electron');
  return path.join(app.getPath('userData'), 'plugin-presets');
}

function tellUser(file: string): void {
  const { toast } = require('../toast-helper') as typeof import('../toast-helper');
  toast.warning('A saved preset could not be read', `It was skipped and left as it is: ${file}`, 8000);
}

export class PluginPresetService {
  /** The files already reported, so that a panel that lists often says it once. */
  private readonly reported = new Set<string>();

  constructor(
    private readonly pluginId: string,
    private readonly root: () => string = defaultRoot,
    private readonly notice: (file: string) => void = tellUser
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
    const id = old?.id ?? randomUUID();
    let text: string;
    let kept: PresetFile;
    try {
      text = JSON.stringify({ version: VERSION, id, pluginId: this.pluginId, name, category, data, createdAt: old?.createdAt ?? now, updatedAt: now } satisfies PresetFile);
      // What the file will give back, so that the answer is what a later list answers.
      kept = parse(text, id);
    } catch (err: unknown) {
      throw new PluginError('VALIDATION_ERROR', `The preset's data cannot be saved as JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.write(id, text);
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
    this.write(id, JSON.stringify(renamed));
    return infoOf(renamed);
  }

  /** Whether the preset was there. The id is looked up among this panel's presets, never made into a path. */
  delete(id: string): boolean {
    const found = this.read().find((p) => p.id === id);
    if (!found) return false;
    try {
      fs.unlinkSync(this.fileOf(found.id));
    } catch (err: unknown) {
      if (codeOf(err) === 'ENOENT') return false;
      throw new PluginError('ENGINE_ERROR', `The preset "${found.name}" could not be deleted: ${err instanceof Error ? err.message : String(err)}`, { reason: 'PRESET_NOT_DELETED' });
    }
    return true;
  }

  private dir(): string {
    return path.join(this.root(), this.pluginId.replace(/[^a-zA-Z0-9@_-]/g, '_'));
  }

  private fileOf(id: string): string {
    return path.join(this.dir(), `${id}.json`);
  }

  private read(): PresetFile[] {
    const dir = this.dir();
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch (err: unknown) {
      if (codeOf(err) === 'ENOENT') return [];
      // Never an empty list: that would look as if the presets were gone.
      throw new PluginError('ENGINE_ERROR', `The saved presets could not be read: ${err instanceof Error ? err.message : String(err)}`, { reason: 'PRESETS_UNREADABLE' });
    }
    return names.filter((n) => PRESET_FILE.test(n)).flatMap((n) => {
      const file = path.join(dir, n);
      try {
        const preset = parse(fs.readFileSync(file, 'utf8'), n.slice(0, -'.json'.length));
        // Two panels' ids can share a folder name; each sees its own presets only.
        return preset.pluginId === this.pluginId ? [preset] : [];
      } catch (err: unknown) {
        this.report(file, err);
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

  private write(id: string, text: string): void {
    const tmp = path.join(this.dir(), `${id}.tmp`);
    try {
      fs.mkdirSync(this.dir(), { recursive: true });
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeFileSync(fd, text);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.fileOf(id));
    } catch (err: unknown) {
      fs.rmSync(tmp, { force: true });
      if (['ENOSPC', 'EDQUOT'].includes(codeOf(err))) {
        throw new PluginError('ENGINE_ERROR', diskSpaceMessage('save this preset'), { reason: DISK_SPACE_CODE });
      }
      throw new PluginError('ENGINE_ERROR', `The preset could not be saved: ${err instanceof Error ? err.message : String(err)}`, { reason: 'PRESET_NOT_SAVED' });
    }
  }
}
