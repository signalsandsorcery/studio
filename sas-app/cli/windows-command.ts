/** `sas command`: the sas command itself on Windows. Studio's folder `bin` goes on the user's own PATH, or off it. */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export interface CommandState {
  /** `bin` is on the PATH. A console that was open before does not know it yet. */
  installed: boolean;
  /** The command's full path, which works in any case. */
  command: string;
  /** Another program's `sas` that stands before it on the PATH, and so is the one that runs. */
  hiddenBy: string | null;
}

const VERBS = { add: 'add', remove: 'remove', status: 'read' } as const;

/** Which `sas` a new console runs, by the PATH's two halves: the system's comes first. */
export function stateOf(bin: string, halves: { system: string; user: string }, isFile: (file: string) => boolean): CommandState {
  const same = (folder: string): boolean => path.win32.normalize(`${folder}\\`).toLowerCase() === path.win32.normalize(`${bin}\\`).toLowerCase();
  const folders = `${halves.system};${halves.user}`.split(';').map((entry) => entry.trim().replace(/^"|"$/g, '')).filter(Boolean);
  const ours = folders.findIndex(same);
  const before = ours < 0 ? folders : folders.slice(0, ours);
  const others = before.flatMap((folder) => ['com', 'exe', 'bat', 'cmd'].map((end) => path.win32.join(folder, `sas.${end}`)));
  return { installed: ours >= 0, command: path.win32.join(bin, 'sas.cmd'), hiddenBy: others.find(isFile) ?? null };
}

const isFile = (file: string): boolean => { try { return fs.statSync(file).isFile(); } catch { return false; } };

/** `studio` is Studio's program: the one that runs this, when `sas` is run as it is installed. */
export async function windowsCommand(words: readonly string[], studio = process.execPath, key?: string): Promise<CommandState> {
  if (process.platform !== 'win32') throw new Error('command is for Windows. On a Mac: Settings, Developer Tools. On Linux the .deb package brings sas.');
  const verb = words.length === 1 && Object.prototype.hasOwnProperty.call(VERBS, words[0]) ? VERBS[words[0] as keyof typeof VERBS] : null;
  if (!verb) throw new Error('command takes one word: add, remove or status.');
  const bin = path.join(path.dirname(studio), 'bin');
  const script = path.join(bin, 'user-path.ps1');
  if (!isFile(script)) throw new Error(`This sas does not belong to an installed Studio: ${script} is not there.`);
  const shell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, verb, bin, ...(key ? [key] : [])];
  const said = await new Promise<string>((done, failed) => {
    execFile(shell, args, { windowsHide: true, timeout: 60_000 }, (error, out, err) => {
      if (error) failed(new Error(`The PATH was not ${verb === 'read' ? 'read' : 'changed'}: ${err.trim() || error.message}`));
      else done(out);
    });
  });
  return stateOf(bin, JSON.parse(said) as { system: string; user: string }, isFile);
}
