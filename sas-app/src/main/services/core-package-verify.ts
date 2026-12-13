/**
 * S-871 P4b (D-499 headless): verify a `.sasproject` package (the engine core's project folder) WITHOUT opening it.
 *
 * The core serves no verifier over the wire (sas-engine-core `l2-package` 30bb10ce: `project.*` has no verify or
 * inspect method; `Package::verify` runs only inside `project.open`), so this is the app's own read-only walk of the
 * package's file table, by the core's rules (`crates/package/src/manifest.rs`, `package.rs` `verify`; ADR 0002
 * "Open, verify, heal"):
 *   - `manifest.json` lists `files` (path -> sha256 + size, blobs included), `logs` (path -> the committed prefix:
 *     size + sha256 of its first `size` bytes) and `audio` (sha -> embedded | external).
 *   - A named file is accepted at its path or in the commit journal under its hash (`.commit/prev/<sha>`); a log at its
 *     path or at `.commit/prev/log-<sha>`; a blob (a sha-named file in a store folder) only at its path. The core checks
 *     a blob by size at open and by hash on first read; this verifier hashes every blob in full (the point of a
 *     verify is to find a damaged blob before the read that would fail).
 *   - Symlinks are never followed (the core refuses them), and a listed path that is absolute or climbs out of the
 *     package is refused, never read. Containment is checked on the FILESYSTEM, not only on the path string: every
 *     folder from the package root down to the file is lstat'ed (a symlinked `audio/`, `.commit/` or deeper folder is
 *     refused), the parent's realpath must lie under the package's realpath, the file is opened
 *     `O_RDONLY | O_NOFOLLOW`, and the opened file must be the one lstat'ed (same device + inode).
 *   - `.lock` (the writer's flock) is refused even when a manifest lists it: it is never opened.
 *   - `manifest.json` first, then `manifest.prev.json` (the previous save, which the core opens when the latest does not
 *     verify).
 *
 * STRICTLY READ-ONLY: every file is opened `O_RDONLY | O_NOFOLLOW` (no create, no truncate, no write), nothing is
 * renamed, healed or deleted, and the package's `.lock` (the writer's flock) is never opened, so a verify can never
 * block a real open. A concurrent commit can rename files mid-walk. Check the observed manifests after evaluating
 * them, retry once on a change, and say so if the second attempt also sees a change.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** `sas_package::SCHEMA` (the library index reads the same: library-index.ts `SUPPORTED_PACKAGE_SCHEMA`, pinned equal). */
export const PACKAGE_SCHEMA = 'sas-project/1';
/** The core's commit journal (`package.rs` `JOURNAL`; library-index.ts `COMMIT_JOURNAL`, pinned equal). */
export const PACKAGE_JOURNAL = path.join('.commit', 'prev');
/** The content-addressed store folders (`package.rs` `STORE_DIRS`). */
export const PACKAGE_STORE_DIRS: readonly string[] = ['plugin-state', 'audio', 'freezes', 'intent-data', 'data', 'stems'];

const SHA256 = /^[0-9a-f]{64}$/u;
const READ_CHUNK = 1 << 20;
/** The package's writer lock (`package.rs` `LOCK`): never opened, even when listed. */
export const PACKAGE_LOCK = '.lock';
/**
 * Every open of a package member: read-only, and a symlink as the last component fails (ELOOP) instead of being
 * followed. `O_NOFOLLOW` exists on macOS and Linux; on Windows Node reports 0 and the lstat checks below stand alone.
 */
export const PACKAGE_OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

export type PackageProblemKind = 'missing' | 'corrupt' | 'refused';

export interface PackageProblem {
  /** The listed path (a log as listed, e.g. `log.jsonl`). */
  path: string;
  kind: PackageProblemKind;
  /** What was found, in words (for the agent and the user). */
  detail: string;
}

export interface PackageVerifyReport {
  /** True only when the verified manifest is `manifest.json` and every listed file, blob and log matches. */
  ok: boolean;
  /** project.json and the manifest are readable and match: the project opens (missing assets aside). */
  structureOk: boolean;
  /** Listed files (named files and blobs) plus logs checked. */
  filesChecked: number;
  blobsChecked: number;
  logsChecked: number;
  corruptFiles: string[];
  missingFiles: string[];
  /** Listed paths that are absolute, climb out of the package, or are symlinks: never read. */
  refusedPaths: string[];
  problems: PackageProblem[];
  /** The manifest the report is about. */
  manifest: 'manifest.json' | 'manifest.prev.json';
  /** In-package prediction of which save passes the core’s open-time file checks. */
  opensAt: 'current' | 'previous' | 'recovery';
  /** Generation of the selected manifest before any healing. */
  openCandidateGeneration: number | null;
  /** Selected save blobs whose bytes fail the content-addressed filename check used on first read. */
  openCandidateBlobErrors: string[];
  generation: number | null;
  formatVersion: number | null;
  savedAt: string | null;
  builtWith: string | null;
  /** Audio the manifest marks `external` (its bytes live outside the package, on this machine only). */
  externalAudio: string[];
  /** An observed manifest changed during both attempts: re-run the verify. */
  changedDuringVerify: boolean;
}

export type PackageVerifyResult =
  | { ok: true; report: PackageVerifyReport }
  | { ok: false; error: 'not_found' | 'not_a_package'; message: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A listed path made absolute inside the package, or null when it is not a plain relative path inside it. */
export function packageMember(pkg: string, rel: string): string | null {
  if (rel === '' || rel.includes('\0') || rel.includes('\\') || path.isAbsolute(rel) || path.win32.isAbsolute(rel)) return null;
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  const abs = path.resolve(pkg, ...parts);
  return abs.startsWith(pkg + path.sep) ? abs : null;
}

function blobHashOf(rel: string): string | null {
  const slash = rel.indexOf('/');
  if (slash <= 0 || !PACKAGE_STORE_DIRS.includes(rel.slice(0, slash))) return null;
  const hash = rel.slice(rel.lastIndexOf('/') + 1).split('.')[0] ?? '';
  return SHA256.test(hash) ? hash : null;
}

type Probe =
  | { kind: 'absent' }
  | { kind: 'symlink'; detail: string }
  | { kind: 'present'; sha256: string; size: number; short: boolean };

/**
 * Is `abs` (already a string-checked member of `pkg`) inside the package on disk? Every folder between the package
 * root and the file must be a real folder, not a symlink (lstat, one component at a time), and the parent's realpath
 * must lie under the package's realpath. Returns null when contained, else why not; 'absent' when a folder is missing.
 */
async function escapes(realPkg: string, pkg: string, abs: string): Promise<string | 'absent' | null> {
  const parts = path.relative(pkg, path.dirname(abs)).split(path.sep).filter((p) => p !== '');
  let cur = pkg;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(cur);
    } catch {
      return 'absent';
    }
    if (st.isSymbolicLink()) return `its folder ${path.relative(pkg, cur)}/ is a symlink (never followed)`;
    if (!st.isDirectory()) return 'absent';
  }
  let realParent: string;
  try {
    realParent = await fs.promises.realpath(path.dirname(abs));
  } catch {
    return 'absent';
  }
  return realParent === realPkg || realParent.startsWith(realPkg + path.sep) ? null : 'its folder resolves outside the package (never followed)';
}

/**
 * Hash a regular file read-only (`O_RDONLY | O_NOFOLLOW`: no create, no truncate, no symlink), streaming, optionally
 * only its first `limit` bytes. A file whose folders leave the package, a symlink, or anything not a regular file is
 * never opened; the opened file must be the one lstat'ed (device + inode), else it is refused.
 */
async function probe(realPkg: string, pkg: string, abs: string, limit?: number): Promise<Probe> {
  const out = await escapes(realPkg, pkg, abs);
  if (out === 'absent') return { kind: 'absent' };
  if (out !== null) return { kind: 'symlink', detail: out };
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(abs);
  } catch {
    return { kind: 'absent' };
  }
  if (st.isSymbolicLink()) return { kind: 'symlink', detail: 'is a symlink (never followed)' };
  if (!st.isFile()) return { kind: 'absent' };
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(abs, PACKAGE_OPEN_FLAGS);
  } catch (e) {
    // ELOOP: the file became a symlink after the lstat (O_NOFOLLOW refused it); anything else: it went away.
    if ((e as NodeJS.ErrnoException).code === 'ELOOP') return { kind: 'symlink', detail: 'is a symlink (never followed)' };
    return { kind: 'absent' };
  }
  try {
    const fst = await fh.stat();
    if (fst.dev !== st.dev || fst.ino !== st.ino || !fst.isFile()) return { kind: 'symlink', detail: 'changed while it was checked (never read)' };
    const hash = createHash('sha256');
    const want = limit ?? Number.POSITIVE_INFINITY;
    const buf = Buffer.allocUnsafe(READ_CHUNK);
    let read = 0;
    while (read < want) {
      const n = Math.min(READ_CHUNK, want - read);
      const { bytesRead } = await fh.read(buf, 0, n, read);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
      read += bytesRead;
    }
    const size = limit === undefined ? read : (await fh.stat()).size;
    return { kind: 'present', sha256: hash.digest('hex'), size, short: limit !== undefined && read < limit };
  } finally {
    await fh.close();
  }
}

interface Entry {
  sha256: string;
  size: number;
}

function entryOf(v: unknown): Entry | null {
  if (!isRecord(v) || typeof v.sha256 !== 'string' || !SHA256.test(v.sha256)) return null;
  if (typeof v.size !== 'number' || !Number.isSafeInteger(v.size) || v.size < 0) return null;
  return { sha256: v.sha256, size: v.size };
}

type FailedItem = {
  kind: PackageProblemKind;
  detail: string;
  // Present only for a blob that passes the size check despite a full integrity problem.
  blobRead?: 'matches' | 'corrupt';
};

/** One listed item, checked at each candidate in turn: the first match wins; else the most telling failure. */
async function checkItem(
  realPkg: string,
  pkg: string,
  cands: readonly string[],
  entry: Entry,
  log: boolean,
  blobHash: string | null = null
): Promise<{ ok: true } | ({ ok: false } & FailedItem)> {
  let seen: FailedItem | null = null;
  for (const abs of cands) {
    const p = await probe(realPkg, pkg, abs, log ? entry.size : undefined);
    if (p.kind === 'absent') continue;
    if (p.kind === 'symlink') {
      seen ??= { kind: 'refused', detail: p.detail };
      continue;
    }
    if (log) {
      if (!p.short && p.sha256 === entry.sha256) return { ok: true };
      seen = { kind: 'corrupt', detail: p.short ? `holds ${p.size} of its ${entry.size} committed bytes` : 'its committed bytes do not match the manifest' };
      continue;
    }
    if (p.size !== entry.size) {
      seen = { kind: 'corrupt', detail: `is ${p.size} bytes, the manifest lists ${entry.size}` };
      continue;
    }
    const manifestMatches = p.sha256 === entry.sha256;
    const blobRead = blobHash === null ? undefined : p.sha256 === blobHash ? 'matches' : 'corrupt';
    if (manifestMatches && blobRead !== 'corrupt') return { ok: true };
    seen = {
      kind: 'corrupt',
      detail: manifestMatches ? 'its sha256 does not match its content-addressed name' : 'its sha256 does not match the manifest',
      blobRead,
    };
  }
  return { ok: false, ...(seen ?? { kind: 'missing', detail: 'is not in the package' }) };
}

interface Walk {
  problems: PackageProblem[];
  lazyBlobErrors: string[];
  sizeValidBlobProblems: number;
  structureOk: boolean;
  files: number;
  blobs: number;
  logs: number;
  externalAudio: string[];
}

async function walk(realPkg: string, pkg: string, m: Record<string, unknown>): Promise<Walk> {
  const problems: PackageProblem[] = [];
  const lazyBlobErrors: string[] = [];
  let sizeValidBlobProblems = 0;
  const files = isRecord(m.files) ? m.files : {};
  const logs = isRecord(m.logs) ? m.logs : {};
  const audio = isRecord(m.audio) ? m.audio : {};
  let blobs = 0;
  let structureOk = Object.prototype.hasOwnProperty.call(files, 'project.json');
  if (!structureOk) problems.push({ path: 'project.json', kind: 'missing', detail: 'is not listed in the manifest' });
  for (const [rel, raw] of Object.entries(files)) {
    const entry = entryOf(raw);
    const abs = packageMember(pkg, rel);
    if (!abs) {
      problems.push({ path: rel, kind: 'refused', detail: 'is not a path inside the package (never read)' });
      continue;
    }
    if (rel === PACKAGE_LOCK) {
      problems.push({ path: rel, kind: 'refused', detail: "is the package's writer lock (never opened)" });
      continue;
    }
    if (!entry) {
      problems.push({ path: rel, kind: 'corrupt', detail: 'its manifest entry has no valid sha256 and size' });
      if (rel === 'project.json') structureOk = false;
      continue;
    }
    const blobHash = blobHashOf(rel);
    if (blobHash !== null) blobs++;
    const cands = blobHash === null ? [abs, path.join(pkg, PACKAGE_JOURNAL, entry.sha256)] : [abs];
    const r = await checkItem(realPkg, pkg, cands, entry, false, blobHash);
    if (!r.ok) {
      problems.push({ path: rel, kind: r.kind, detail: r.detail });
      if (r.blobRead !== undefined) sizeValidBlobProblems++;
      if (r.blobRead === 'corrupt') lazyBlobErrors.push(rel);
      if (rel === 'project.json') structureOk = false;
    }
  }
  for (const [rel, raw] of Object.entries(logs)) {
    const entry = entryOf(raw);
    const abs = packageMember(pkg, rel);
    if (!abs) {
      problems.push({ path: rel, kind: 'refused', detail: 'is not a path inside the package (never read)' });
      continue;
    }
    if (rel === PACKAGE_LOCK) {
      problems.push({ path: rel, kind: 'refused', detail: "is the package's writer lock (never opened)" });
      continue;
    }
    if (!entry) {
      problems.push({ path: rel, kind: 'corrupt', detail: 'its manifest entry has no valid sha256 and size' });
      continue;
    }
    const r = await checkItem(realPkg, pkg, [abs, path.join(pkg, PACKAGE_JOURNAL, `log-${entry.sha256}`)], entry, true);
    if (!r.ok) problems.push({ path: rel, kind: r.kind, detail: r.detail });
  }
  const externalAudio = Object.entries(audio)
    .filter(([sha, a]) => SHA256.test(sha) && isRecord(a) && a.mode === 'external')
    .map(([sha, a]) => `audio/${sha}.${String((a as Record<string, unknown>).ext ?? '')}`)
    .sort();
  return { problems, lazyBlobErrors, sizeValidBlobProblems, structureOk, files: Object.keys(files).length, blobs, logs: Object.keys(logs).length, externalAudio };
}

type ManifestRead = { bytes: Buffer; m: Record<string, unknown> } | { error: string; bytes?: Buffer };

async function readManifest(pkg: string, name: string): Promise<ManifestRead> {
  const abs = path.join(pkg, name);
  try {
    const st = await fs.promises.lstat(abs);
    if (st.isSymbolicLink()) return { error: `${name} is a symlink` };
  } catch {
    return { error: `${name} is missing` };
  }
  let bytes: Buffer;
  try {
    bytes = await fs.promises.readFile(abs, { flag: PACKAGE_OPEN_FLAGS });
  } catch (e) {
    return { error: `${name}: ${e instanceof Error ? e.message : String(e)}` };
  }
  let m: unknown;
  try {
    m = JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    return { error: `${name} is not JSON`, bytes };
  }
  if (!isRecord(m)) return { error: `${name} is not an object`, bytes };
  if (m.schema !== PACKAGE_SCHEMA) return { error: `${name}: schema ${String(m.schema)} is not ${PACKAGE_SCHEMA}`, bytes };
  if (!isRecord(m.files)) return { error: `${name} has no file table`, bytes };
  return { bytes, m };
}

function sameManifest(before: ManifestRead, after: ManifestRead): boolean {
  if (before.bytes && after.bytes) return before.bytes.equals(after.bytes);
  return !before.bytes && !after.bytes && 'error' in before && 'error' in after && before.error === after.error;
}

function clean(w: Walk): boolean {
  return w.structureOk && w.problems.length === 0;
}

function passesOpenChecks(w: Walk): boolean {
  return w.structureOk && w.problems.length === w.sizeValidBlobProblems;
}

/** Verify the package at `packagePath` (read-only). */
export async function verifySasprojectPackage(packagePath: string): Promise<PackageVerifyResult> {
  let pkg: string;
  let realPkg: string;
  try {
    const st = await fs.promises.lstat(packagePath);
    if (st.isSymbolicLink()) pkg = await fs.promises.realpath(packagePath);
    else pkg = path.resolve(packagePath);
    if (!(await fs.promises.stat(pkg)).isDirectory()) return { ok: false, error: 'not_a_package', message: `${packagePath} is not a folder.` };
    // Containment is judged against the package's real location (a symlinked ancestor such as /tmp is not an escape).
    realPkg = await fs.promises.realpath(pkg);
  } catch {
    return { ok: false, error: 'not_found', message: `No project at: ${packagePath}` };
  }

  let changed = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const cur = await readManifest(pkg, 'manifest.json');
    const curWalk = 'm' in cur ? await walk(realPkg, pkg, cur.m) : null;
    let reportOn: { m: Record<string, unknown>; w: Walk; name: PackageVerifyReport['manifest'] } | null =
      'm' in cur && curWalk ? { m: cur.m, w: curWalk, name: 'manifest.json' } : null;
    let openCandidate = reportOn && passesOpenChecks(reportOn.w) ? reportOn : null;
    let previousChanged = false;
    if (!openCandidate) {
      const prev = await readManifest(pkg, 'manifest.prev.json');
      if ('m' in prev) {
        const prevWalk = await walk(realPkg, pkg, prev.m);
        const previous = { m: prev.m, w: prevWalk, name: 'manifest.prev.json' } as const;
        if (passesOpenChecks(prevWalk)) openCandidate = previous;
        // The report is about manifest.json when it can be read; else about the previous save.
        reportOn ??= previous;
      }
      previousChanged = !sameManifest(prev, await readManifest(pkg, 'manifest.prev.json'));
    }
    // The writer publishes previous first and current last. Recheck current
    // after the entire fallback walk so the verdict uses the same observation.
    const currentAfter = await readManifest(pkg, 'manifest.json');
    changed = previousChanged || !sameManifest(cur, currentAfter);
    if (changed && attempt === 0) continue;
    if (!reportOn) {
      const message = changed
        ? `"${path.basename(pkg)}" changed while it was being verified; run the verify again.`
        : `"${path.basename(pkg)}" has no readable project manifest (${'error' in cur ? cur.error : 'manifest.json'}).`;
      return { ok: false, error: 'not_a_package', message };
    }
    const { m, w, name } = reportOn;
    const pick = (k: PackageProblemKind): string[] => w.problems.filter((p) => p.kind === k).map((p) => p.path);
    const appVersion = typeof m.appVersion === 'string' ? m.appVersion : null;
    const coreVersion = typeof m.coreVersion === 'string' ? m.coreVersion : null;
    const savedAt = typeof m.savedAt === 'string' ? m.savedAt : null;
    const builtWith = appVersion || coreVersion
      ? [appVersion ? `app ${appVersion}` : null, coreVersion ? `core ${coreVersion}` : null, savedAt ? `saved ${savedAt.slice(0, 10)}` : null]
          .filter((x): x is string => x !== null)
          .join(' · ')
      : null;
    return {
      ok: true,
      report: {
        ok: name === 'manifest.json' && clean(w) && !changed,
        structureOk: w.structureOk,
        filesChecked: w.files + w.logs,
        blobsChecked: w.blobs,
        logsChecked: w.logs,
        corruptFiles: pick('corrupt'),
        missingFiles: pick('missing'),
        refusedPaths: pick('refused'),
        problems: w.problems,
        manifest: name,
        opensAt: openCandidate ? (openCandidate.name === 'manifest.json' ? 'current' : 'previous') : 'recovery',
        openCandidateGeneration: typeof openCandidate?.m.generation === 'number' ? openCandidate.m.generation : null,
        openCandidateBlobErrors: openCandidate?.w.lazyBlobErrors ?? [],
        generation: typeof m.generation === 'number' ? m.generation : null,
        formatVersion: typeof m.formatVersion === 'number' ? m.formatVersion : null,
        savedAt,
        builtWith,
        externalAudio: w.externalAudio,
        changedDuringVerify: changed,
      },
    };
  }
  /* istanbul ignore next: the loop always returns on its second pass */
  throw new Error('unreachable');
}
