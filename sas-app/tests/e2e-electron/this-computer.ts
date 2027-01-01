import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join, relative } from 'node:path';
import { test } from '@playwright/test';

/** What differs between the computers these tests run on: the command key, the app's folder and the list of processes. */

export const MAC = process.platform === 'darwin', WINDOWS = process.platform === 'win32';
/** The key of the app's own shortcuts. */
export const MOD = MAC ? 'Meta' : 'Control';

/** At the start of a test that records. */
export const needsRecording = (): void => test.skip(WINDOWS, 'Studio does not record on Windows yet: recording-elsewhere.spec.ts');

/** The app's folder in the disposable home. It refuses the home of the person whose computer this is. */
export function appFolder(): string {
  const home = homedir();
  if (home === userInfo().homedir) throw Error('This test only writes to a disposable home folder.');
  if (MAC) return join(home, 'Library/Application Support/signals-and-sorcery');
  if (!WINDOWS) return join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'signals-and-sorcery');
  const roaming = process.env.APPDATA ?? '', inside = relative(home, roaming);
  if (!roaming || inside.startsWith('..') || /^[A-Za-z]:/.test(inside)) throw Error('APPDATA is not in the disposable home folder.');
  return join(roaming, 'signals-and-sorcery');
}

/** Where the engine keeps what is its own, in the disposable home. Linux has one place for what can be made again and one for its lists. */
export function engineFolder(what: 'renders' | 'lists' = 'renders'): string {
  appFolder(); // refuses a home that is not disposable
  if (MAC) return join(homedir(), 'Library/Application Support/sas-core');
  if (WINDOWS) return join(homedir(), 'AppData/Local/signals-and-sorcery/sas-core');
  return join(what === 'lists' ? process.env.XDG_STATE_HOME || join(homedir(), '.local/state') : process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'sas-core');
}

/** This account may not read the file, or it may again. Windows has rights in the place of modes. */
export function setReadable(file: string, readable: boolean): void {
  if (!WINDOWS) return chmodSync(file, readable ? 0o644 : 0o000);
  const everyone = '*S-1-1-0';
  execFileSync('icacls', [file, ...(readable ? ['/remove:d', everyone] : ['/deny', `${everyone}:(RD)`])], { stdio: ['ignore', 'ignore', 'inherit'] });
}

/** The folder takes no new file and gives none away, or it does again. Windows has rights in the place of modes. */
export function setClosed(folder: string, closed: boolean): void {
  if (!WINDOWS) return chmodSync(folder, closed ? 0o555 : 0o755);
  const everyone = '*S-1-1-0';
  execFileSync('icacls', [folder, ...(closed ? ['/deny', `${everyone}:(WD,AD,DC)`] : ['/remove:d', everyone])], { stdio: ['ignore', 'ignore', 'inherit'] });
}

/** macOS has it in /usr/sbin, most Linux systems in /usr/bin. */
const LSOF = ['/usr/sbin/lsof', '/usr/bin/lsof'].find(existsSync) ?? 'lsof';

export type Process = { kind: string; pid: number; mb: number; cpuSeconds: number; handles: number };
/** The app and every process under it. */
export function processes(root: number): Process[] {
  const kindOf = (pid: number, command: string, name: string) => pid === root ? 'main' : /--type=([\w-]+)/.exec(command)?.[1] ?? name;
  type One = { pid: number; parent: number; mb: number; cpuSeconds: number; command: string; name: string; handles: number };
  const under = (all: One[]) => {
    const mine = new Set([root]);
    for (let before = 0; before !== mine.size;) { before = mine.size; for (const one of all) if (mine.has(one.parent)) mine.add(one.pid); }
    return all.filter(({ pid }) => mine.has(pid));
  };
  if (WINDOWS) {
    const list = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,KernelModeTime,UserModeTime,HandleCount,Name,CommandLine | ConvertTo-Json -Compress';
    const all = (JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', list], { encoding: 'utf8', maxBuffer: 1 << 26, windowsHide: true })) as Record<string, string | number | null>[])
      .map(p => ({ pid: Number(p.ProcessId), parent: Number(p.ParentProcessId), mb: Number(p.WorkingSetSize) / 1048576, cpuSeconds: (Number(p.KernelModeTime) + Number(p.UserModeTime)) / 1e7,
        handles: Number(p.HandleCount), name: String(p.Name), command: String(p.CommandLine ?? '') }));
    return under(all).filter(({ name }) => !/^(powershell|conhost)\.exe$/i.test(name))
      .map(({ pid, mb, cpuSeconds, handles, name, command }) => ({ kind: kindOf(pid, command, name), pid, mb: Math.round(mb), cpuSeconds: Math.round(cpuSeconds * 100) / 100, handles }));
  }
  const all = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,rss=,time=,command='], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')
    .map(line => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d:.]+)\s+(.*)$/.exec(line)).filter(match => match !== null)
    .map(([, pid, parent, rss, time, command]) => ({ pid: Number(pid), parent: Number(parent), mb: Number(rss) / 1024, cpuSeconds: time!.split(':').reduce((sum, part) => sum * 60 + Number(part), 0), command: command!, name: command!.split(' ')[0]!.split('/').pop()!, handles: 0 }));
  return under(all).filter(({ command }) => !/^\S*\/(ps|lsof) /.test(command)).map(({ pid, mb, cpuSeconds, command, name, handles }) => {
    try { handles = execFileSync(LSOF, ['-n', '-P', '-p', String(pid)], { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').length - 2; } catch { /* it is gone */ }
    return { kind: kindOf(pid, command, name), pid, mb: Math.round(mb), cpuSeconds: Math.round(cpuSeconds * 100) / 100, handles };
  });
}

const SYSTEM = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
/** The process that listens on a port of this computer, 0 when none does. */
export function listenerOf(port: string | number | undefined): number {
  if (!port) throw Error('No port was named.');
  if (WINDOWS) {
    const line = execFileSync(join(SYSTEM, 'netstat.exe'), ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true }).split('\n').map(one => one.trim().split(/\s+/)).find(([, at, from]) => at === `127.0.0.1:${port}` && from === '0.0.0.0:0');
    return Number(line?.at(-1) ?? 0);
  }
  try { return Number(execFileSync(LSOF, ['-nPt', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim()); } catch (error) {
    if ((error as { status?: number }).status === 1) return 0; // nobody listens there
    throw error;
  }
}

/** 0 and 1 are never meant: the first is the test itself, or everything it started. */
const real = (pid: number): number => { if (!(Number.isInteger(pid) && pid > 1)) throw Error(`There is no such process: ${pid}`); return pid; };
export const end = (pid: number): void => { process.kill(real(pid), 'SIGKILL'); };
const windows = (what: 'NtSuspendProcess' | 'NtResumeProcess', pid: number): void => {
  const code = `$t = Add-Type -PassThru -Name P -Namespace N -MemberDefinition '[DllImport("ntdll.dll")] public static extern int ${what}(System.IntPtr h);'; $p = Get-Process -Id ${real(pid)} -ErrorAction Stop; exit $t::${what}($p.Handle)`;
  execFileSync(join(SYSTEM, 'WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', code], { windowsHide: true });
};
/** The process stands still until `goOn`. */
export const hold = (pid: number): void => { if (WINDOWS) windows('NtSuspendProcess', pid); else process.kill(real(pid), 'SIGSTOP'); };
export const goOn = (pid: number): void => { if (WINDOWS) windows('NtResumeProcess', pid); else process.kill(real(pid), 'SIGCONT'); };

/** The names in a zip file. */
export const zipNames = (zip: string): string[] => (WINDOWS ? execFileSync(join(SYSTEM, 'tar.exe'), ['-tf', zip], { encoding: 'utf8' }) : execFileSync('/usr/bin/unzip', ['-Z1', zip], { encoding: 'utf8' })).trim().split(/\r?\n/);
export const unzip = (zip: string, folder: string): void => {
  mkdirSync(folder, { recursive: true });
  if (WINDOWS) execFileSync(join(SYSTEM, 'tar.exe'), ['-xf', zip, '-C', folder]); else execFileSync('/usr/bin/unzip', ['-q', zip, '-d', folder]);
};
