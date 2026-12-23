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
import { retryOnBusySync } from '../../shared/retry-fs';
import * as fs from 'fs';
import * as path from 'path';
import { DISK_SPACE_CODE, diskSpaceMessage } from '../../shared/disk-space-message';
import { PluginPresets, type PresetFiles } from '../../shared/plugin-presets';
import { PluginError } from '../../shared/types/plugin-sdk.types';

const PRESET_FILE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/;

const codeOf = (err: unknown): string => (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' ? err.code : '');

function defaultRoot(): string {
  // Required late: tests and headless starts have no Electron.
  const { app } = require('electron') as typeof import('electron');
  return path.join(app.getPath('userData'), 'plugin-presets');
}

function tellUser(file: string): void {
  const { toast } = require('../toast-helper') as typeof import('../toast-helper');
  toast.warning('A saved preset could not be read', `It was skipped and left as it is: ${file}`, 8000);
}

function presetFolder(dir: () => string): PresetFiles {
  const fileOf = (id: string): string => path.join(dir(), `${id}.json`);
  return {
    where: fileOf,
    read: (id) => fs.readFileSync(fileOf(id), 'utf8'),
    ids: () => {
      try {
        return fs.readdirSync(dir()).filter((n) => PRESET_FILE.test(n)).map((n) => n.slice(0, -'.json'.length));
      } catch (err: unknown) {
        if (codeOf(err) === 'ENOENT') return [];
        // Never an empty list: that would look as if the presets were gone.
        throw new PluginError('ENGINE_ERROR', `The saved presets could not be read: ${err instanceof Error ? err.message : String(err)}`, { reason: 'PRESETS_UNREADABLE' });
      }
    },
    remove: (id) => {
      try {
        fs.unlinkSync(fileOf(id));
        return true;
      } catch (err: unknown) {
        if (codeOf(err) === 'ENOENT') return false;
        throw err;
      }
    },
    write: (id, text) => {
      const tmp = path.join(dir(), `${id}.tmp`);
      try {
        fs.mkdirSync(dir(), { recursive: true });
        const fd = fs.openSync(tmp, 'w');
        try {
          fs.writeFileSync(fd, text);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        retryOnBusySync(() => fs.renameSync(tmp, fileOf(id)));
      } catch (err: unknown) {
        fs.rmSync(tmp, { force: true });
        if (['ENOSPC', 'EDQUOT'].includes(codeOf(err))) {
          throw new PluginError('ENGINE_ERROR', diskSpaceMessage('save this preset'), { reason: DISK_SPACE_CODE });
        }
        throw new PluginError('ENGINE_ERROR', `The preset could not be saved: ${err instanceof Error ? err.message : String(err)}`, { reason: 'PRESET_NOT_SAVED' });
      }
    },
  };
}

export class PluginPresetService extends PluginPresets {
  constructor(pluginId: string, root: () => string = defaultRoot, notice: (file: string) => void = tellUser) {
    super(pluginId, presetFolder(() => path.join(root(), pluginId.replace(/[^a-zA-Z0-9@_-]/g, '_'))), notice, randomUUID);
  }
}
