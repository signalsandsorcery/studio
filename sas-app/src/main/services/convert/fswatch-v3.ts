/**
 * A reader of the log that the lab's pinned file-access recorder writes. The recorder is put into a child process with
 * `DYLD_INSERT_LIBRARIES` and writes one line per call to `SAS_FSWATCH_LOG`.
 *
 * The lab's ONE judge of these logs is `sas_guard::lab_watch` (Rust, core repo). The app worktree cannot build it, so
 * this module reads only what T1s needs, with the judge's own write rule (`lab_watch.rs`: `O_WRITE_FLAGS` = O_WRONLY |
 * O_RDWR | O_APPEND | O_CREAT | O_TRUNC; an fopen mode with w, a or +; the 12 `WRITE_CALLS`) and its location rule
 * (absolute; relative to the record's dirpath / todirpath / fdpath; relative to the pid's header cwd). It FAILS
 * CLOSED: a write whose location it cannot place, a line it cannot read, or a header of another version is a
 * violation, never a pass.
 *
 * Pure: no I/O.
 */

import * as path from 'path';

/**
 * The recorder's folder in the lab, and the file's sha256. Built from the plug-in host's repository at
 * d664330733fb1f13589c842f1ff32f8d6a7592d3 (plugins/fswatch/sas_lab_fswatch.c) with Apple clang 16.0.0 (clang-1600.0.26.6)
 * for arm64; SOURCE.txt beside it has the command, and the same command makes the same bytes.
 */
export const FSWATCH_PIN = 'recorder-53cc7243';
export const FSWATCH_SHA256 = '53cc7243c8c4f4a81c6957c476ed327dc838859f740e6891d2e499328ffa5624';

/** `lab_watch.rs` O_WRITE_FLAGS. */
export const O_WRITE_FLAGS = 0x1 | 0x2 | 0x8 | 0x200 | 0x400;
/** `lab_watch.rs` WRITE_CALLS. */
export const WRITE_CALLS: readonly string[] = [
  'creat', 'rename', 'renameat', 'unlink', 'unlinkat', 'mkdir', 'mkdirat', 'rmdir', 'truncate', 'ftruncate', 'symlink', 'link',
];
const TWO_PATH_CALLS: readonly string[] = ['rename', 'renameat', 'symlink', 'link'];

export interface FswatchRecord {
  lineNo: number;
  line: string;
  call: string;
  pid: number;
  keys: Record<string, string>;
  paths: string[];
  /** true: a write; false: a provable read. */
  write: boolean;
  /** Absolute locations, or null when one cannot be placed (fail closed). */
  locations: string[] | null;
}

export interface FswatchLog {
  records: FswatchRecord[];
  /** Lines that are not a header, a PRE or a POST of the v3 grammar (each one fails T1s). */
  unreadable: Array<{ lineNo: number; line: string; why: string }>;
  headers: number;
}

/** `lab_watch::unescape_field` (the escapes the recorder writes). Throws on a malformed escape. */
export function unescapeField(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    const code = c.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) throw new Error(`a raw control byte in ${JSON.stringify(s)}`);
    if (c !== '\\') {
      out += c;
      continue;
    }
    const e = s[i + 1];
    if (e === '\\') out += '\\';
    else if (e === 't') out += '\t';
    else if (e === 'n') out += '\n';
    else if (e === 'r') out += '\r';
    else if (e === 'x' && /^[0-9a-f]{2}$/.test(s.slice(i + 2, i + 4))) {
      out += String.fromCharCode(parseInt(s.slice(i + 2, i + 4), 16));
      i += 2;
    } else throw new Error(`a malformed escape in ${JSON.stringify(s)}`);
    i += 1;
  }
  return out;
}

function parseKeys(field: string): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const kv of field.split(',')) {
    const at = kv.indexOf('=');
    if (at <= 0) throw new Error(`a key without '=' (${kv})`);
    keys[kv.slice(0, at)] = unescapeField(kv.slice(at + 1));
  }
  return keys;
}

function isWrite(call: string, keys: Record<string, string>): boolean {
  if (call === 'open' || call === 'openat') {
    const f = keys.flags;
    if (f === undefined || !/^0x[0-9a-f]+$/.test(f)) return true; // unknown flags: a write (fail closed)
    return (parseInt(f.slice(2), 16) & O_WRITE_FLAGS) !== 0;
  }
  if (call === 'fopen') {
    const m = keys.fmode;
    return m === undefined || /[wa+]/.test(m);
  }
  return WRITE_CALLS.includes(call);
}

function locate(rec: { call: string; keys: Record<string, string>; paths: string[] }, cwd: string | null): string[] | null {
  if (rec.keys.trunc === '1') return null;
  if (rec.call === 'ftruncate' || rec.call === 'fchdir') {
    const p = rec.keys.fdpath;
    return p && p !== '?' ? [p] : null;
  }
  const out: string[] = [];
  for (let i = 0; i < rec.paths.length; i++) {
    const p = rec.paths[i] as string;
    if (rec.call === 'symlink' && i === 0) continue; // the link's target text is no location
    if (p.startsWith('/')) {
      out.push(p);
      continue;
    }
    const base = i === 0 ? (rec.keys.dirpath ?? cwd) : (rec.keys.todirpath ?? cwd);
    if (!base || base === '?' || !base.startsWith('/') || p === '') return null;
    out.push(path.join(base, p));
  }
  return out;
}

/** Read a whole log. The first line must be a v3 header. */
export function parseFswatchLog(text: string): FswatchLog {
  const records: FswatchRecord[] = [];
  const unreadable: FswatchLog['unreadable'] = [];
  const cwdOf = new Map<number, string | null>();
  let headers = 0;
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  lines.forEach((line: string, idx: number): void => {
    const lineNo = idx + 1;
    try {
      const f = line.split('\t');
      if (f[0] === 'fswatch') {
        if (f[1] !== 'v3' || !/^pid=[1-9][0-9]*$/.test(f[2] ?? '') || !(f[3] ?? '').startsWith('cwd=')) {
          throw new Error('a header that is not v3');
        }
        headers += 1;
        const cwd = unescapeField((f[3] as string).slice(4));
        cwdOf.set(Number((f[2] as string).slice(4)), cwd === '?' ? null : cwd);
        return;
      }
      if (headers === 0) throw new Error('a record before the header');
      const call = f[0] ?? '';
      if (!/^[a-z]+(\.ret)?$/.test(call) || f.length < 3) throw new Error('not a record');
      const keys = parseKeys(f[1] as string);
      if (call.endsWith('.ret')) {
        // A POST: the result of its PRE. T1s judges the PRE (a write attempt counts whatever its result).
        return;
      }
      const pid = Number(keys.pid);
      if (!Number.isInteger(pid) || pid <= 0) throw new Error('no pid');
      const want = TWO_PATH_CALLS.includes(call) ? 2 : 1;
      const raw = f.slice(2);
      if (raw.length !== want) throw new Error(`${raw.length} path fields, ${want} expected`);
      // A path is raw (',' is raw there) but may carry escapes.
      const paths = raw.map((p: string) => (p === '-' ? p : unescapeField(p)));
      const base = { call, keys, paths };
      const write = isWrite(call, keys);
      records.push({ lineNo, line, call, pid, keys, paths, write, locations: locate(base, cwdOf.get(pid) ?? null) });
    } catch (err: unknown) {
      unreadable.push({ lineNo, line, why: err instanceof Error ? err.message : String(err) });
    }
  });
  return { records, unreadable, headers };
}

/** APFS folds case; a judge compares folded, `..`-applied paths. */
export function foldPath(p: string): string {
  return path.resolve(p).normalize('NFC').toLowerCase();
}

function under(loc: string, root: string): boolean {
  const l = foldPath(loc);
  const r = foldPath(root);
  return l === r || l.startsWith(r.endsWith('/') ? r : `${r}/`);
}

export interface T1sJudgement {
  /** Write attempts on a protected path that no named exemption covers. */
  protectedWrites: FswatchRecord[];
  /** Write attempts outside every allowed root (when allowed roots are given). */
  outsideWrites: FswatchRecord[];
  /** Writes whose location cannot be placed: a violation (fail closed). */
  unplaceableWrites: FswatchRecord[];
  /** Exempted writes, with the exemption's name (e.g. SQLite's `-shm` read-mark). */
  exempted: Array<{ record: FswatchRecord; why: string }>;
  unreadable: FswatchLog['unreadable'];
  /** Positive control: did the recorder log any record at all, and the input? */
  sawAnything: boolean;
  sawInput: boolean;
  writes: number;
}

export interface T1sRules {
  /** The v1 paths (folders or files). A write in or under one is a violation unless exempted. */
  protectedRoots: readonly string[];
  /** When given, every write must lie in or under one of these (or be exempted). */
  allowedRoots?: readonly string[];
  /** Named exemptions: a write on exactly one of these paths is listed, never a violation. */
  exemptions?: ReadonlyArray<{ path: string; why: string }>;
  /** A path the run must have read (the positive control). */
  input?: string;
}

/** Judge a log against T1s's rules. Green = all three violation lists and `unreadable` empty, `sawAnything` true. */
export function judgeT1s(log: FswatchLog, rules: T1sRules): T1sJudgement {
  const out: T1sJudgement = {
    protectedWrites: [],
    outsideWrites: [],
    unplaceableWrites: [],
    exempted: [],
    unreadable: log.unreadable,
    sawAnything: log.records.length > 0,
    sawInput: false,
    writes: 0,
  };
  const want = rules.input ? foldPath(rules.input) : null;
  for (const r of log.records) {
    if (want && r.locations?.some((l: string) => foldPath(l) === want)) out.sawInput = true;
    if (!r.write) continue;
    out.writes += 1;
    if (r.locations === null) {
      out.unplaceableWrites.push(r);
      continue;
    }
    for (const loc of r.locations) {
      const ex = rules.exemptions?.find((e) => foldPath(e.path) === foldPath(loc));
      if (ex) {
        out.exempted.push({ record: r, why: ex.why });
        continue;
      }
      if (rules.protectedRoots.some((p: string) => under(loc, p))) {
        if (!out.protectedWrites.includes(r)) out.protectedWrites.push(r);
      }
      if (rules.allowedRoots && !rules.allowedRoots.some((a: string) => under(loc, a))) {
        if (!out.outsideWrites.includes(r)) out.outsideWrites.push(r);
      }
    }
  }
  return out;
}

/** True when the judgement is green. */
export function t1sGreen(j: T1sJudgement): boolean {
  return (
    j.sawAnything &&
    j.protectedWrites.length === 0 &&
    j.outsideWrites.length === 0 &&
    j.unplaceableWrites.length === 0 &&
    j.unreadable.length === 0
  );
}
