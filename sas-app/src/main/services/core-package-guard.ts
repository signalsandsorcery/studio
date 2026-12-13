/**
 * S-487 (L5 S4, red team N5 / re-read NS4 + N4): the capability tools never write into the open core package behind
 * the engine's back. Its files are the core's: a write there is unlogged, unundoable and races the writer.
 *
 * The check is path-based and conservative (it refuses a path that MAY be inside the package):
 *   - paths are expanded (`~`, `~/`, `~\`), resolved against the command's own cwd (shell_exec runs in `params.cwd`,
 *     never the app's), and canonicalised: the deepest existing ancestor goes through `realpath` (symlinks), and on
 *     macOS / Windows the comparison is case-insensitive (APFS and NTFS are, by default);
 *   - for `shell_exec`, every argument is a candidate (a bare `Song.sasproject` next to a cwd of its parent counts), and
 *     so is the value after `=` in an `--opt=value` argument;
 *   - it runs at the registry gate and again in the two tools right after their consent dialog, so a call that started
 *     before the core project opened is caught too.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import { getCurrentCoreProject } from './core-project-state';
import { mkRemediation } from './next-steps-engine';

export const WRITE_INSIDE_CORE_PACKAGE = 'write_inside_core_package';

const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** `p` made absolute against `base`, with its deepest existing ancestor realpath'ed; lower-cased where case folds. */
export function canonicalPath(p: string, base: string = process.cwd()): string {
  let abs = path.resolve(base, expandHome(p));
  const rest: string[] = [];
  for (;;) {
    try {
      abs = path.join(fs.realpathSync.native(abs), ...rest);
      break;
    } catch {
      const parent = path.dirname(abs);
      if (parent === abs) {
        abs = path.join(abs, ...rest);
        break;
      }
      rest.unshift(path.basename(abs));
      abs = parent;
    }
  }
  return CASE_INSENSITIVE ? abs.toLowerCase() : abs;
}

/** Whether `p` (resolved against `base`) names the open core package or something inside it. */
export function isInsideCorePackage(p: string, base: string = process.cwd()): boolean {
  const pkg = getCurrentCoreProject()?.path;
  if (!pkg) return false;
  const root = canonicalPath(pkg);
  const target = canonicalPath(p, base);
  return target === root || target.startsWith(root + path.sep);
}

/** The paths a capability call names that the guard checks, each with the directory it is relative to. */
function candidates(name: string, params: Record<string, unknown>): Array<{ p: string; base: string }> {
  const out: Array<{ p: string; base: string }> = [];
  if (name === 'fs_write_file' && typeof params.path === 'string' && params.path !== '') out.push({ p: params.path, base: process.cwd() });
  // S-522 r2 (red team S-1): the export's destination folder (the tool and the dialog door both check it).
  if (name === 'arrangement_export' && typeof params.path === 'string' && params.path !== '') out.push({ p: params.path, base: process.cwd() });
  // S-638: the bounce and export tools' destination files (their parent folders are made or checked there)
  if ((name === 'export_audio' || name === 'export_track_audio' || name === 'export_midi_bundle') && typeof params.output === 'string' && params.output.trim() !== '') {
    out.push({ p: params.output.trim(), base: process.cwd() });
  }
  if (name === 'shell_exec') {
    const cwd = typeof params.cwd === 'string' && params.cwd !== '' ? path.resolve(expandHome(params.cwd)) : process.cwd();
    out.push({ p: cwd, base: process.cwd() });
    if (Array.isArray(params.args)) {
      for (const a of params.args) {
        if (typeof a !== 'string' || a === '') continue;
        out.push({ p: a, base: cwd });
        const eq = a.indexOf('=');
        if (a.startsWith('-') && eq > 0 && eq < a.length - 1) out.push({ p: a.slice(eq + 1), base: cwd });
      }
    }
  }
  return out;
}

/** The refusal, or null when the call names nothing inside the open package (always null with no core project). */
export function corePackageWriteRefusal(name: string, params: Record<string, unknown>): OperationResult | null {
  if (!getCurrentCoreProject()) return null;
  const hit = candidates(name, params).find((c) => isInsideCorePackage(c.p, c.base));
  if (!hit) return null;
  return {
    success: false,
    action: name,
    message: `'${name}' refused: ${hit.p} is inside the open project's package, which the engine owns`,
    error: WRITE_INSIDE_CORE_PACKAGE,
    remediation: mkRemediation('fs_path_invalid', {
      reason: 'The open project is a package the engine writes; files inside it change only through the project tools.',
      fix: 'Write outside the package, or change the project through its tools. Do not retry the same path.',
      retryable: false,
    }),
  };
}
