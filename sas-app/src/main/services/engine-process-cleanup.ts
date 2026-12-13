/**
 * S-175 — at quit, clean up THIS app's own audio engine, never anything else.
 *
 * The quit path used to finish with `pkill -f sas-audio-engine` (Windows: `taskkill /IM
 * sas-audio-engine.exe`): every process whose command line merely CONTAINS the name — another S&S
 * instance's engine, a ctest binary under sas-audio-engine/build-tests, a build or a script that
 * mentions the path. Now the app snapshots its own engine tree BEFORE it stops the engine (our
 * engine child + its descendants: the sas-plugin-host sandboxes, scan children; plus a direct
 * child of ours still running our engine binary — a lingering pre-restart engine), and after the
 * stop kills only the snapshot's survivors whose command line is unchanged (a reused PID is never
 * touched). The startup orphan cleanup (AudioEngineManager.killProcessOnPort: our port + a name
 * check, by PID) is unchanged.
 *
 * Pure helpers (parse / tree / survivors) + thin platform calls.
 */
import { execSync } from 'child_process';

export interface ProcRow {
  pid: number;
  ppid: number;
  /** The full command line (Windows: CommandLine, often with a quoted executable). */
  command: string;
}

/** `ps -A -o pid=,ppid=,command=` → rows (malformed lines skipped). */
export function parsePsRows(output: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of output.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3].trim() });
  }
  return rows;
}

/** PowerShell Win32_Process JSON (one object or an array) → rows. */
export function parseWin32Rows(json: string): ProcRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  const list: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  const rows: ProcRow[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const p = item as Record<string, unknown>;
    if (typeof p.ProcessId !== 'number' || typeof p.ParentProcessId !== 'number') continue;
    rows.push({ pid: p.ProcessId, ppid: p.ParentProcessId, command: typeof p.CommandLine === 'string' ? p.CommandLine.trim() : '' });
  }
  return rows;
}

/** Does this command line run exactly `binary` (POSIX `path args`, Windows `"path" args`)? */
export function runsBinary(command: string, binary: string): boolean {
  if (!binary) return false;
  return command === binary || command.startsWith(`${binary} `) || command === `"${binary}"` || command.startsWith(`"${binary}" `);
}

/**
 * What this app owns: `enginePid` and every descendant of it, plus any DIRECT child of `appPid`
 * running exactly `engineBinary` (and its descendants). Nothing matched by name alone.
 */
export function ownedEngineTree(rows: readonly ProcRow[], opts: { enginePid: number | null; appPid: number; engineBinary: string | null }): ProcRow[] {
  const roots = new Set<number>();
  if (opts.enginePid !== null && opts.enginePid > 0) roots.add(opts.enginePid);
  if (opts.engineBinary) {
    for (const r of rows) if (r.ppid === opts.appPid && runsBinary(r.command, opts.engineBinary)) roots.add(r.pid);
  }
  const byParent = new Map<number, ProcRow[]>();
  for (const r of rows) byParent.set(r.ppid, [...(byParent.get(r.ppid) ?? []), r]);
  const owned = new Map<number, ProcRow>();
  const queue: number[] = [...roots];
  for (const r of rows) if (roots.has(r.pid)) owned.set(r.pid, r);
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    for (const child of byParent.get(pid) ?? []) {
      if (owned.has(child.pid) || child.pid === opts.appPid) continue;
      owned.set(child.pid, child);
      queue.push(child.pid);
    }
  }
  owned.delete(opts.appPid);
  return [...owned.values()];
}

/** The snapshot's processes still alive with the SAME command line (a reused PID differs). */
export function survivors(snapshot: readonly ProcRow[], now: readonly ProcRow[]): ProcRow[] {
  const alive = new Map(now.map((r) => [r.pid, r.command]));
  return snapshot.filter((r) => alive.get(r.pid) === r.command);
}

/** The process table, or [] when it can't be read (never throws). */
export function readProcessTable(): ProcRow[] {
  try {
    if (process.platform === 'win32') {
      const json = execSync(
        'powershell -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, CommandLine | ConvertTo-Json -Compress"',
        { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }
      );
      return parseWin32Rows(json);
    }
    return parsePsRows(execSync('ps -A -o pid=,ppid=,command=', { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return [];
  }
}

/** Kill the snapshot's survivors (re-read now); returns what was killed. Never throws. */
export function killOwnedSurvivors(snapshot: readonly ProcRow[], table: () => ProcRow[] = readProcessTable): ProcRow[] {
  if (snapshot.length === 0) return [];
  const left = survivors(snapshot, table());
  for (const r of left) {
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /PID ${r.pid} /T /F`, { stdio: 'ignore', windowsHide: true });
      } else {
        process.kill(r.pid, 'SIGKILL');
      }
      console.log(`[EngineCleanup] killed our leftover pid ${r.pid}: ${r.command.slice(0, 160)}`);
    } catch {
      /* gone meanwhile */
    }
  }
  return left;
}
