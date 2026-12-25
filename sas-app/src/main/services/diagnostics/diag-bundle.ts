/**
 * S-484 (ADR 0011, the app half; Steve D-421 privacy default, D-422 "Yes, bundles I hand over"): "Save diagnostics
 * bundle…", a zip of the three log folders that Steve hands over himself (nothing uploads).
 *
 * What goes in:
 *   - the diagnostic files of `core/`, `host/` and `app/` (only names of the D5 pattern, regular files, never a link),
 *     newest first, up to 100 MiB of stored bytes; what did not fit is listed in the manifest;
 *   - `manifest.json`: versions, the Mac's model / RAM / OS, the mode, the files and what was left out.
 * What never goes in: the salt (it lives in userData, and no file named `salt` is ever read), database or project
 * files, anything that is not a diagnostic log.
 *
 * Names and paths are hashed by default (the writers already hash document names, D8). The bundle also hashes, in
 * every record, any string holding the home folder's path, and a `plugin.stderr` record's text whole. A per-bundle
 * "Include names and paths" tick keeps the records as written and adds `names.json` (hash → name for the names the
 * app can offer, the open song's and its plug-ins') and the home path to the manifest.
 */

import archiver from 'archiver';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { retryOnBusy } from '../../../shared/retry-fs';
import { hashName, parseDiagFileName } from './diag-common';

export const BUNDLE_CAP_BYTES = 100 * 1024 * 1024;

export interface BundleFolder {
  /** the entry folder inside the zip: core | host | app */
  label: 'core' | 'host' | 'app';
  dir: string;
}

export interface BundleOptions {
  folders: readonly BundleFolder[];
  outPath: string;
  includeNames: boolean;
  salt: string;
  homeDir: string;
  /** extra manifest members (versions, machine, mode, core's logInfo) */
  manifest: Record<string, unknown>;
  /** what the logs scramble → the name to read there (the open song, its plug-ins); only written with includeNames */
  names?: Readonly<Record<string, string>>;
  capBytes?: number;
  now?: () => Date;
}

export interface BundleResult {
  path: string;
  files: string[];
  omitted: string[];
  bytes: number;
}

export { defaultBundleName } from './diag-common';

interface Candidate {
  label: BundleFolder['label'];
  dir: string;
  name: string;
  size: number;
  mtimeMs: number;
  gz: boolean;
}

function candidates(folders: readonly BundleFolder[]): Candidate[] {
  const out: Candidate[] = [];
  for (const f of folders) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(f.dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const parsed = parseDiagFileName(name);
      if (!parsed) continue;
      try {
        const st = fs.lstatSync(path.join(f.dir, name));
        if (!st.isFile()) continue;
        out.push({ label: f.label, dir: f.dir, name, size: st.size, mtimeMs: st.mtimeMs, gz: parsed.gz });
      } catch {
        // vanished
      }
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
}

/** Absolute paths in diagnostic text outside the configured home. */
const ABSOLUTE_PATH = /(^|[\s"'=:(,[])\/(Users|Volumes|private|tmp|var|Applications|Library|opt|home)\//;
// Forward-slash UNC paths must start elsewhere than a URL's scheme separator.
const WINDOWS_ABSOLUTE_PATH = /(^|[\s"'=:(,[])(?:[A-Za-z]:[\\/]|(?:\\\\|(?<!:)\/\/)[^\\/\s]+[\\/][^\\/\s]+)/;

export function holdsPath(v: string, home: string): boolean {
  return (home.length > 1 && v.includes(home)) || ABSOLUTE_PATH.test(v) || WINDOWS_ABSOLUTE_PATH.test(v);
}

/** Fields that say where something is: `path`, `source_file`, `sampleDir`. Theirs is a name even without a folder before it. */
const PATH_FIELD = /(?:^|[_-])(?:paths?|files?|filenames?|dirs?|directory|cwd)$/i;
const CAMEL_PATH_FIELD = /[a-z](?:Paths?|Files?|Filenames?|Dirs?|Directory)$/;
/** Already hashed by its writer, or a web address: kept. */
const NO_NAME = /^(?:h:[0-9a-f]{8}$|https?:\/\/|$)/i;

/**
 * Hash every string in `v` that holds a path or stands in a field for one; returns the new value (object keys are
 * left: records use fixed keys). `all` hashes every string, however deep.
 */
export function redactValue(v: unknown, home: string, salt: string, all = false, field = ''): unknown {
  if (typeof v === 'string') {
    const named = (PATH_FIELD.test(field) || CAMEL_PATH_FIELD.test(field)) && !NO_NAME.test(v);
    return all || named || holdsPath(v, home) ? hashName(salt, v) : v;
  }
  if (Array.isArray(v)) return v.map((x) => redactValue(x, home, salt, all, field));
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) o[k] = redactValue(x, home, salt, all, k);
    return o;
  }
  return v;
}

/**
 * One line as it goes into a default (names hashed) bundle. A torn or non-JSON line is hashed whole (it can hold
 * anything). A `plugin.stderr` record's `fields` strings are hashed whole.
 */
export function redactLine(line: string, home: string, salt: string): string {
  if (line.trim() === '') return line;
  let rec: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return JSON.stringify({ redactedLine: hashName(salt, line) });
    rec = parsed as Record<string, unknown>;
  } catch {
    return JSON.stringify({ redactedLine: hashName(salt, line) });
  }
  const { fields, ...rest } = rec;
  const out = redactValue(rest, home, salt) as Record<string, unknown>;
  if ('fields' in rec) out.fields = redactValue(fields, home, salt, rec.msg === 'plugin.stderr');
  return JSON.stringify(out);
}

function readText(c: Candidate): string {
  const raw = fs.readFileSync(path.join(c.dir, c.name));
  return c.gz ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8');
}

export async function buildDiagBundle(opts: BundleOptions): Promise<BundleResult> {
  const cap = opts.capBytes ?? BUNDLE_CAP_BYTES;
  const now = (opts.now ?? ((): Date => new Date()))();
  const picked: Candidate[] = [];
  const omitted: string[] = [];
  let used = 0;
  for (const c of candidates(opts.folders)) {
    if (used + c.size > cap) {
      omitted.push(`${c.label}/${c.name}`);
      continue;
    }
    used += c.size;
    picked.push(c);
  }

  fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
  const tmp = `${opts.outPath}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  const files: string[] = [];
  const write = new Promise<void>((resolve, reject) => {
    const output = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 });
    const archive = archiver('zip', { zlib: { level: 6 } });
    output.on('close', () => resolve());
    output.on('error', reject);
    archive.on('error', reject);
    archive.pipe(output);
    for (const c of picked) {
      try {
        if (opts.includeNames) {
          const entry = `${c.label}/${c.name}`;
          archive.append(fs.readFileSync(path.join(c.dir, c.name)), { name: entry });
          files.push(entry);
        } else {
          const entry = `${c.label}/${c.name.replace(/\.gz$/, '')}`;
          const text = readText(c)
            .split('\n')
            .map((l) => redactLine(l, opts.homeDir, opts.salt))
            .join('\n');
          archive.append(text, { name: entry });
          files.push(entry);
        }
      } catch (err: unknown) {
        // S3: the code only; an fs message carries the absolute path
        omitted.push(`${c.label}/${c.name} (unreadable: ${(err as NodeJS.ErrnoException).code ?? 'error'})`);
      }
    }
    const manifest: Record<string, unknown> = {
      schema: 1,
      createdAt: now.toISOString(),
      includeNames: opts.includeNames,
      ...opts.manifest,
      files,
      omitted,
      capBytes: cap,
    };
    if (opts.includeNames) manifest.homeDir = opts.homeDir;
    const written = opts.includeNames ? manifest : { ...(redactValue(manifest, opts.homeDir, opts.salt) as Record<string, unknown>), files, omitted };
    archive.append(JSON.stringify(written, null, 2), { name: 'manifest.json' });
    if (opts.includeNames && opts.names && Object.keys(opts.names).length > 0) {
      const table: Record<string, string> = {};
      for (const [written, name] of Object.entries(opts.names)) table[hashName(opts.salt, written)] = name;
      archive.append(JSON.stringify(table, null, 2), { name: 'names.json' });
    }
    void archive.finalize();
  });
  try {
    await write;
    await retryOnBusy(() => fs.renameSync(tmp, opts.outPath));
  } catch (err: unknown) {
    // A disk that is full, a folder that is gone: nothing half written stays beside the user's files.
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return { path: opts.outPath, files, omitted, bytes: fs.statSync(opts.outPath).size };
}
