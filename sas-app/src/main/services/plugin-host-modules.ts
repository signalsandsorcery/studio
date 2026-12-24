/**
 * What the app gives an installed plugin instead of a copy of its own: React and the plugin SDK. A plugin is built without
 * them and lies in a folder that has no node_modules.
 */
import * as fs from 'fs';
import Module from 'module';
import * as path from 'path';

const GIVEN = /^(react|react-dom|@signalsandsorcery\/plugin-sdk)(\/|$)/;
type Resolve = (request: string, parent: { filename?: string | null } | null | undefined, ...rest: unknown[]) => string;
const loader = Module as unknown as { _resolveFilename: Resolve };
const folders = new Set<string>();

export function giveHostModules(pluginFolder: string): void {
  if (folders.size === 0) {
    const usual = loader._resolveFilename;
    loader._resolveFilename = function resolve(request, parent, ...rest) {
      const from = parent?.filename;
      const given = GIVEN.test(request) && typeof from === 'string' && [...folders].some((folder) => from.startsWith(folder));
      return given ? require.resolve(request) : usual.call(this, request, parent, ...rest);
    };
  }
  folders.add(fs.realpathSync(pluginFolder) + path.sep);
}
