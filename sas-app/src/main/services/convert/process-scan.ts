/**
 * S-550 slice A3 (note §0.3 G5 S9, C13, R2-N3): is another S&S running? A run refuses, naming the process, when it
 * finds another S&S main process (packaged or dev) or another engine (the C++ engine or the core), other than this
 * process and its own children. It runs once before the snapshot and once again after the clone pass.
 *
 * Matching is by IDENTITY, never by a pattern over a command line (so the scan can never match itself, the memory's
 * pgrep self-match):
 *   - a packaged app: its executable is `<X>.app/Contents/MacOS/<Y>` and `<X>.app/Contents/Info.plist`'s
 *     CFBundleIdentifier is exactly the app's id;
 *   - a dev app: a generic Electron executable (`…/Electron.app/Contents/MacOS/Electron`, which proves nothing alone)
 *     whose argv names a file inside a folder whose package.json `name` is the app's (resolved against the
 *     process's cwd when relative);
 *   - an engine: an executable named `sas-audio-engine` or `sas-core` inside an S&S resources path.
 *
 * The OS reads (`ps`, `lsof` for a candidate's cwd, the plist and package.json reads) are injected, so tests drive
 * fakes. The default reader runs `ps` and `lsof` with argv arrays (no shell).
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { APP_DISPLAY_NAME } from '../../../shared/constants/app-display-name';

export const APP_BUNDLE_ID = 'com.stevehiehn.signals-and-sorcery';
export const APP_PACKAGE_NAME = 'signals-and-sorcery';
export const ENGINE_EXECUTABLES: readonly string[] = ['sas-audio-engine', 'sas-core'];

export interface ProcRow {
  pid: number;
  ppid: number;
  /** The executable path (ps `comm`). */
  exe: string;
  /** The whole command line as ps shows it (argv joined by spaces). */
  args: string;
}

export interface ProcessScanDeps {
  listProcesses(): Promise<ProcRow[]>;
  /** A process's cwd, or null when it cannot be read. */
  cwdOf(pid: number): Promise<string | null>;
  readFile(p: string): string | null;
  selfPid: number;
}

export interface OtherSas {
  pid: number;
  kind: 'packaged-app' | 'dev-app' | 'engine';
  exe: string;
}

function appBundleOf(exe: string): string | null {
  const m = /^(.*?\.app)\/Contents\/MacOS\/[^/]+$/.exec(exe);
  return m ? (m[1] as string) : null;
}

function bundleIdOf(appDir: string, read: ProcessScanDeps['readFile']): string | null {
  const plist = read(path.join(appDir, 'Contents', 'Info.plist'));
  if (!plist) return null;
  const m = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]*)<\/string>/.exec(plist);
  return m ? (m[1] as string).trim() : null;
}

function isGenericElectron(exe: string): boolean {
  return /\/Electron\.app\/Contents\/MacOS\/Electron$/.test(exe);
}

/** The nearest folder at or above `p` holding a package.json, and its name. */
function packageNameAbove(p: string, read: ProcessScanDeps['readFile']): string | null {
  let dir = p;
  for (let i = 0; i < 12; i++) {
    const raw = read(path.join(dir, 'package.json'));
    if (raw) {
      try {
        const name = (JSON.parse(raw) as { name?: unknown }).name;
        return typeof name === 'string' ? name : null;
      } catch {
        return null;
      }
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

function descendantsOf(rows: readonly ProcRow[], root: number): Set<number> {
  const out = new Set<number>([root]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of rows) {
      if (!out.has(r.pid) && out.has(r.ppid)) {
        out.add(r.pid);
        grew = true;
      }
    }
  }
  return out;
}

/** Every other S&S process (this process and its descendants excluded). */
export async function findOtherSas(deps: ProcessScanDeps): Promise<OtherSas[]> {
  const rows = await deps.listProcesses();
  const mine = descendantsOf(rows, deps.selfPid);
  const out: OtherSas[] = [];
  for (const r of rows) {
    if (mine.has(r.pid)) continue;
    const base = path.basename(r.exe);
    if (ENGINE_EXECUTABLES.includes(base) && /\/(resources|Resources)\//.test(r.exe)) {
      out.push({ pid: r.pid, kind: 'engine', exe: r.exe });
      continue;
    }
    if (isGenericElectron(r.exe)) {
      // argv after the executable: each token that looks like a path is resolved against the cwd.
      const rest = r.args.startsWith(r.exe) ? r.args.slice(r.exe.length) : r.args;
      const tokens = rest.split(/\s+/).filter((t: string) => t.length > 0 && !t.startsWith('-'));
      let cwd: string | null | undefined;
      for (const t of tokens) {
        let abs = t;
        if (!path.isAbsolute(t)) {
          if (cwd === undefined) cwd = await deps.cwdOf(r.pid);
          if (!cwd) continue;
          abs = path.resolve(cwd, t);
        }
        if (packageNameAbove(path.dirname(abs), deps.readFile) === APP_PACKAGE_NAME || packageNameAbove(abs, deps.readFile) === APP_PACKAGE_NAME) {
          out.push({ pid: r.pid, kind: 'dev-app', exe: r.exe });
          break;
        }
      }
      continue;
    }
    const app = appBundleOf(r.exe);
    if (app && bundleIdOf(app, deps.readFile) === APP_BUNDLE_ID) out.push({ pid: r.pid, kind: 'packaged-app', exe: r.exe });
  }
  return out;
}

/** The refusal's words (C13). */
export function otherSasRefusal(found: readonly OtherSas[]): string {
  const f = found[0] as OtherSas;
  const what = f.kind === 'engine' ? `an S&S engine (${path.basename(f.exe)}, pid ${f.pid})` : `another ${APP_DISPLAY_NAME} (pid ${f.pid})`;
  return `Quit ${what} first: a copy is only made while this is the one S&S running.`;
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}

/** The real OS reader (macOS). */
export function defaultProcessScanDeps(): ProcessScanDeps {
  return {
    selfPid: process.pid,
    async listProcesses(): Promise<ProcRow[]> {
      // Two reads keyed by pid: comm (the executable path, with spaces) and args.
      const [comm, args] = await Promise.all([run('/bin/ps', ['-axww', '-o', 'pid=,ppid=,comm=']), run('/bin/ps', ['-axww', '-o', 'pid=,args='])]);
      const argsOf = new Map<number, string>();
      for (const line of args.split('\n')) {
        const m = /^\s*(\d+)\s+(.*)$/.exec(line);
        if (m) argsOf.set(Number(m[1]), m[2] as string);
      }
      const rows: ProcRow[] = [];
      for (const line of comm.split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (!m) continue;
        const pid = Number(m[1]);
        rows.push({ pid, ppid: Number(m[2]), exe: (m[3] as string).trim(), args: argsOf.get(pid) ?? '' });
      }
      return rows;
    },
    async cwdOf(pid: number): Promise<string | null> {
      try {
        const out = await run('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']);
        const line = out.split('\n').find((l: string) => l.startsWith('n'));
        return line ? line.slice(1) : null;
      } catch {
        return null;
      }
    },
    readFile(p: string): string | null {
      try {
        return fs.readFileSync(p, 'utf8');
      } catch {
        return null;
      }
    },
  };
}
