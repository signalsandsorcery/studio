/**
 * S-550 slice A1 (the copy converter, note `copy-converter-2026-11-11.md` rev 3 §0.3 G1-G7, §5 T1/T1m): the BYTE
 * ORACLE. Before and after a converter run it fingerprints everything §0.2 protects, so a run that changes one v1
 * byte, adds one v1 file or touches one v1 mtime turns the comparison red.
 *
 * What it hashes (T1):
 *   - the music DB's main file and its `-wal`, bytes + size + mtime;
 *   - a LOGICAL dump of the DB (every table, its schema SQL and every row ordered by its key), read through the
 *     caller's own v1 connection (the fixture holds it open across before and after, so the `-wal` lifecycle does not
 *     change between them);
 *   - every entry under the v1 userData (files: bytes + size + mtime + mode; folders: mode + mtime; links: their
 *     text): this covers every `.sasproj`, `.sasproj-backups/`, `render-cache/`, `layer-stems/` and the listing
 *     itself ("no new entry");
 *   - every media file a project references (they may live outside the userData), the same facts.
 *
 * `-shm` is EXCLUDED, by name, everywhere: it is SQLite's wal-index, and any WAL reader (the snapshot's own read-only
 * connection is one) may write its read-mark there with no data change (note §5 T1).
 *
 * Pure reads: every file is opened O_RDONLY (fs.readFileSync); nothing here writes. It imports no app runtime (T2).
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** The facts one entry contributes. `sha256` is of the bytes (files) or the link text (links); null for folders. */
export interface EntryFacts {
  kind: 'file' | 'dir' | 'symlink' | 'other';
  sha256: string | null;
  size: number;
  /** Nanoseconds since the epoch, as a decimal string (BigInt stat: a futimes of 1 ns is still seen). */
  mtimeNs: string;
  mode: number;
}

/** A logical reader over the v1 DB: the caller's own connection (better-sqlite3's surface, narrowed). */
export interface DumpConnection {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

export interface V1OraclePaths {
  /** The v1 userData folder (the fixture's, never the user's: the caller checks). */
  userData: string;
  /** The music DB's main file. */
  dbPath: string;
  /** Every media file a project references (absolute; may lie outside `userData`). */
  media: readonly string[];
}

export interface V1Fingerprint {
  dbMain: EntryFacts | null;
  dbWal: EntryFacts | null;
  /** sha256 of the logical dump (schema + rows). */
  logicalDump: string;
  /** Every entry under userData by its relative path (`-shm` excluded), the DB files included. */
  tree: Record<string, EntryFacts>;
  /** Every media path → its facts (null: missing). */
  media: Record<string, EntryFacts | null>;
}

/** Why an entry is left out of the oracle (one rule, named in T1). */
export function isExcludedFromOracle(name: string): boolean {
  return name.endsWith('-shm');
}

function sha256(b: Buffer | string): string {
  return createHash('sha256').update(b).digest('hex');
}

/** One entry's facts, through lstat (a link is never followed). Null when it does not exist. */
export function entryFacts(p: string): EntryFacts | null {
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(p, { bigint: true });
  } catch {
    return null;
  }
  const base = { size: Number(st.size), mtimeNs: st.mtimeNs.toString(), mode: Number(st.mode) };
  if (st.isSymbolicLink()) return { kind: 'symlink', sha256: sha256(fs.readlinkSync(p)), ...base };
  if (st.isDirectory()) return { kind: 'dir', sha256: null, ...base };
  if (st.isFile()) return { kind: 'file', sha256: sha256(fs.readFileSync(p)), ...base };
  return { kind: 'other', sha256: null, ...base };
}

/** Every entry under `root` (relative paths, sorted), links never followed, `-shm` excluded. */
export function treeFacts(root: string): Record<string, EntryFacts> {
  const out: Record<string, EntryFacts> = {};
  const walk = (dir: string, rel: string): void => {
    const names = fs.readdirSync(dir).sort();
    for (const name of names) {
      if (isExcludedFromOracle(name)) continue;
      const abs = path.join(dir, name);
      const r = rel ? `${rel}/${name}` : name;
      const f = entryFacts(abs);
      if (!f) continue;
      out[r] = f;
      if (f.kind === 'dir') walk(abs, r);
    }
  };
  walk(root, '');
  return out;
}

function jsonCell(v: unknown): unknown {
  if (Buffer.isBuffer(v)) return { $bytes: v.toString('hex') };
  if (typeof v === 'bigint') return { $int: v.toString() };
  return v;
}

/**
 * The logical dump's hash: every table of `sqlite_master` (its SQL), then every row in key order. A table without
 * rowid is ordered by its primary key columns; every other table by rowid. Indexes, triggers and views contribute
 * their SQL.
 */
export function logicalDumpSha(db: DumpConnection): string {
  const h = createHash('sha256');
  const objects = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name`).all() as Array<{
    type: string;
    name: string;
    sql: string | null;
  }>;
  for (const o of objects) {
    h.update(`${o.type}\0${o.name}\0${o.sql ?? ''}\0`);
    if (o.type !== 'table' || o.name.startsWith('sqlite_')) continue;
    const q = `"${o.name.replace(/"/g, '""')}"`;
    const withoutRowid = /\bWITHOUT\s+ROWID\b/i.test(o.sql ?? '');
    let order = 'rowid';
    if (withoutRowid) {
      const pk = (db.prepare(`PRAGMA table_info(${q})`).all() as Array<{ name: string; pk: number }>)
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => `"${c.name.replace(/"/g, '""')}"`);
      order = pk.length > 0 ? pk.join(', ') : '1';
    }
    for (const row of db.prepare(`SELECT * FROM ${q} ORDER BY ${order}`).all() as Array<Record<string, unknown>>) {
      const cells = Object.keys(row)
        .sort()
        .map((k) => [k, jsonCell(row[k])]);
      h.update(JSON.stringify(cells));
      h.update('\n');
    }
  }
  return h.digest('hex');
}

/** T1's fingerprint of the v1 state. `db` is the fixture's own (held-open) v1 connection. */
export function fingerprintV1(paths: V1OraclePaths, db: DumpConnection): V1Fingerprint {
  const media: Record<string, EntryFacts | null> = {};
  for (const m of [...paths.media].sort()) media[m] = entryFacts(m);
  return {
    dbMain: entryFacts(paths.dbPath),
    dbWal: entryFacts(`${paths.dbPath}-wal`),
    logicalDump: logicalDumpSha(db),
    tree: treeFacts(paths.userData),
    media,
  };
}

function sameFacts(a: EntryFacts | null, b: EntryFacts | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind === 'dir' && b.kind === 'dir') return a.mode === b.mode && a.mtimeNs === b.mtimeNs;
  return a.kind === b.kind && a.sha256 === b.sha256 && a.size === b.size && a.mtimeNs === b.mtimeNs && a.mode === b.mode;
}

/** Which section of §0.2 a userData entry belongs to (for the diff's words). */
export function sectionOf(rel: string): string {
  if (/(^|\/)\.sasproj-backups(\/|$)/.test(rel)) return 'sasproj-backups';
  if (rel.endsWith('.sasproj')) return 'sasproj';
  if (rel === 'render-cache' || rel.startsWith('render-cache/')) return 'render-cache';
  if (rel === 'layer-stems' || rel.startsWith('layer-stems/')) return 'layer-stems';
  return 'userData';
}

/** Every difference between two fingerprints, one line each; empty when T1 is green. */
export function diffV1(before: V1Fingerprint, after: V1Fingerprint): string[] {
  const out: string[] = [];
  if (!sameFacts(before.dbMain, after.dbMain)) out.push('db: the main file changed');
  if (!sameFacts(before.dbWal, after.dbWal)) out.push('db-wal: the -wal changed');
  if (before.logicalDump !== after.logicalDump) out.push('db-dump: the logical dump changed');
  const keys = new Set([...Object.keys(before.tree), ...Object.keys(after.tree)]);
  for (const k of [...keys].sort()) {
    const a = before.tree[k] ?? null;
    const b = after.tree[k] ?? null;
    if (sameFacts(a, b)) continue;
    const what = a === null ? 'added' : b === null ? 'removed' : 'changed';
    out.push(`${sectionOf(k)}: ${k} ${what}`);
  }
  const mediaKeys = new Set([...Object.keys(before.media), ...Object.keys(after.media)]);
  for (const k of [...mediaKeys].sort()) {
    if (!sameFacts(before.media[k] ?? null, after.media[k] ?? null)) out.push(`media: ${k} changed`);
  }
  return out;
}
