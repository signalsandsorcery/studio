/**
 * T1 (the trial path, finding (2)): the plugin-host child a production core is started with.
 *
 * `sas-core --plugin-host <path>` is default-off (S-530): without it the core runs with no plugin hosting ("an app that
 * cannot load an instrument", doc 12 K2). `npm run build:native:core` stages the shipped child `sas-host-child` and its
 * editor dylib (`libsummoner_editor.dylib`, or `libsas_hc_editor.dylib` from a pre-rename child: the child's own output
 * name, which it dlopens) BESIDE the core binary (`resources/sas-core/<arch>/`); the child resolves the
 * dylib beside itself. The app passes the child only when both are staged there, as an absolute, canonical path (the
 * core's live-path guard and `check_program` read it as given). A lab core never gets it (its children are the lab's).
 */

import * as fs from 'fs';
import * as path from 'path';

export const HOST_CHILD_BINARY = 'sas-host-child';
/**
 * #583: the editor dylib by the child's own output name, newest first: `libsummoner_editor.dylib` since the rename,
 * `libsas_hc_editor.dylib` from a pinned child that predates it (the child dlopens its own name beside itself).
 */
export const HOST_CHILD_EDITOR_DYLIBS = ['libsummoner_editor.dylib', 'libsas_hc_editor.dylib'] as const;
export const HOST_CHILD_EDITOR_DYLIB = HOST_CHILD_EDITOR_DYLIBS[0];

export interface HostChildFs {
  isFile(p: string): boolean;
  realpath(p: string): string;
}

const realFs: HostChildFs = {
  isFile: (p: string): boolean => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  },
  realpath: (p: string): string => fs.realpathSync(p),
};

/**
 * The staged child beside `coreBinaryPath`, or null with the reason (logged by the caller). macOS requires the editor
 * dylib beside it; the Linux and Windows children have no editor dylib (their editors are in-process). Windows: the
 * child is `sas-host-child.exe` (the public summoner-host, staged under the child's name, as on Linux).
 */
export function stagedHostChild(
  coreBinaryPath: string,
  platform: NodeJS.Platform = process.platform,
  io: HostChildFs = realFs
): { path: string | null; why: string | null } {
  const p = platform === 'win32' ? path.win32 : path;
  const dir = p.dirname(coreBinaryPath);
  const name = platform === 'win32' ? `${HOST_CHILD_BINARY}.exe` : HOST_CHILD_BINARY;
  const child = p.join(dir, name);
  if (!io.isFile(child)) return { path: null, why: `no ${name} beside the core (${dir})` };
  if (platform === 'darwin' && !HOST_CHILD_EDITOR_DYLIBS.some((name) => io.isFile(path.join(dir, name)))) {
    return { path: null, why: `${HOST_CHILD_BINARY} is staged without ${HOST_CHILD_EDITOR_DYLIBS.join(' or ')} beside it (${dir})` };
  }
  try {
    return { path: io.realpath(child), why: null };
  } catch (err: unknown) {
    return { path: null, why: `${child} could not be resolved: ${err instanceof Error ? err.message : String(err)}` };
  }
}
