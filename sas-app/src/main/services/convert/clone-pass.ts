/**
 * S-550 slice A3 (note §0.3 G1, R2-S6, R2-S7; §2.7 C9): the clone pass. It runs AFTER the DB snapshot, from the
 * paths the snapshot names, and turns every source file the plan will use into a private copy under
 * `<runDir>/files/<n>.<ext>`. After it, no stage opens a path in the v1 tree.
 *
 *   - A source is `lstat`ed. A link is followed to READ only: its `realpath` (read-only) is the source, the TARGET
 *     must be a regular file, and the result is reported "via symlink". A link to a folder or a non-regular file is
 *     refused and reported.
 *   - A folder-valued path is never copied recursively: reported `directory` (the caller nulls the value, C9).
 *   - `SF_DATALESS` (an iCloud / Optimize Storage file not on this Mac): never read, never cloned (that would
 *     download it and change its on-disk state, which T1 cannot see); reported "not downloaded: open it in Finder
 *     first". The flags come from `stat -f %Xf` (which lstats; it never opens the file).
 *   - The copy is `copyFile(…, COPYFILE_FICLONE)`: an APFS clone on one volume (free), a streamed read-only copy across
 *     volumes. The destination is created fresh (COPYFILE_EXCL) and must come out a regular file.
 *   - A file missing at clone time is reported. The same real file named twice is copied once.
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/** macOS `SF_DATALESS` (sys/stat.h). */
export const SF_DATALESS = 0x40000000;

export interface CloneRequest {
  /** The caller's key for this path (a row id + field). */
  key: string;
  source: string;
}

export type CloneStatus = 'cloned' | 'missing' | 'dataless' | 'directory' | 'not-regular' | 'error';

export interface CloneOutcome {
  key: string;
  source: string;
  status: CloneStatus;
  /** The plan's file id (`f<n>`) and its path relative to the run folder (`files/f<n>.<ext>`), when cloned. */
  fileId?: string;
  rel?: string;
  viaSymlink?: boolean;
  bytes?: number;
  /** Did the copy share the source's volume (a clone, no bytes twice)? */
  sameVolume?: boolean;
  error?: string;
}

export interface ClonePassDeps {
  /** `st_flags` of each path (lstat), or null when unreadable. */
  flagsOf(paths: readonly string[]): Promise<Map<string, number | null>>;
}

function extOf(p: string): string {
  const e = path.extname(p).slice(1).toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(e) ? e : 'bin';
}

/** Where each request's real file is, or why it cannot be read (no file is opened here). */
function resolveSource(source: string): { real: string; viaSymlink: boolean } | { status: CloneStatus; error?: string } {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(source);
  } catch {
    return { status: 'missing' };
  }
  let real = source;
  let viaSymlink = false;
  if (st.isSymbolicLink()) {
    try {
      real = fs.realpathSync(source);
      st = fs.lstatSync(real);
      viaSymlink = true;
    } catch {
      return { status: 'missing', error: 'a link whose target is gone' };
    }
  }
  if (st.isDirectory()) return { status: 'directory' };
  if (!st.isFile()) return { status: 'not-regular' };
  return { real, viaSymlink };
}

/** Clone every request into `<runDir>/files/`. */
/** `idPrefix`: the file ids' prefix, so a second pass into the same `files/` (S-559: the sampler sounds, named by the
 * Edit copy, after B0) never reuses an id or a name. */
export async function clonePass(requests: readonly CloneRequest[], runDir: string, deps: ClonePassDeps = defaultClonePassDeps(), idPrefix = 'f'): Promise<CloneOutcome[]> {
  const filesDir = path.join(runDir, 'files');
  fs.mkdirSync(filesDir, { mode: 0o700, recursive: true });
  const resolved = requests.map((r) => ({ r, s: resolveSource(r.source) }));
  const reals = resolved.flatMap((x) => ('real' in x.s ? [x.s.real] : []));
  const flags = reals.length > 0 ? await deps.flagsOf([...new Set(reals)]) : new Map<string, number | null>();
  const byReal = new Map<string, CloneOutcome>();
  const out: CloneOutcome[] = [];
  let n = 0;
  for (const { r, s } of resolved) {
    if (!('real' in s)) {
      out.push({ key: r.key, source: r.source, status: s.status, ...(s.error ? { error: s.error } : {}) });
      continue;
    }
    const f = flags.get(s.real);
    if (f === undefined || f === null) {
      out.push({ key: r.key, source: r.source, status: 'error', error: 'its flags could not be read (not opened)' });
      continue;
    }
    if ((f & SF_DATALESS) !== 0) {
      out.push({ key: r.key, source: r.source, status: 'dataless', viaSymlink: s.viaSymlink, error: 'not downloaded: open it in Finder first' });
      continue;
    }
    const seen = byReal.get(s.real);
    if (seen) {
      out.push({ ...seen, key: r.key, source: r.source, viaSymlink: s.viaSymlink });
      continue;
    }
    const fileId = `${idPrefix}${n++}`;
    const rel = `files/${fileId}.${extOf(s.real)}`;
    const dest = path.join(runDir, rel);
    try {
      await fs.promises.copyFile(s.real, dest, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
      const dst = fs.lstatSync(dest);
      if (!dst.isFile()) throw new Error('the copy is not a regular file');
      const src = fs.lstatSync(s.real);
      const o: CloneOutcome = { key: r.key, source: r.source, status: 'cloned', fileId, rel, viaSymlink: s.viaSymlink, bytes: dst.size, sameVolume: src.dev === fs.lstatSync(filesDir).dev };
      byReal.set(s.real, o);
      out.push(o);
    } catch (err: unknown) {
      const code = (err as { code?: string }).code;
      out.push({ key: r.key, source: r.source, status: code === 'ENOENT' ? 'missing' : 'error', error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

/** `stat -f %Xf` in batches (argv, no shell): it lstats each path and prints its flags in hex. */
export function defaultClonePassDeps(): ClonePassDeps {
  return {
    async flagsOf(paths: readonly string[]): Promise<Map<string, number | null>> {
      const out = new Map<string, number | null>();
      for (let i = 0; i < paths.length; i += 200) {
        const batch = paths.slice(i, i + 200);
        const text = await new Promise<string | null>((resolve) =>
          execFile('/usr/bin/stat', ['-f', '%Xf', ...batch], (err, stdout) => resolve(err ? null : String(stdout)))
        );
        const lines = text === null ? [] : text.split('\n');
        batch.forEach((p: string, j: number) => {
          const v = lines[j];
          out.set(p, v !== undefined && /^[0-9a-fA-F]+$/.test(v.trim()) ? parseInt(v.trim(), 16) : null);
        });
      }
      return out;
    },
  };
}
