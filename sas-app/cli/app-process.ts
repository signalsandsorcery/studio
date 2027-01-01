/** `sas start` and `sas quit`: Studio itself, with its window or without one. */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { ApiClient } from './api-client';

export interface Runtime { execPath: string; electron: boolean; platform: NodeJS.Platform; cliDir: string; env: NodeJS.ProcessEnv }
export interface Launch { exe: string; args: string[]; env: NodeJS.ProcessEnv }

const here = (): Runtime => ({ execPath: process.execPath, electron: Boolean(process.versions.electron), platform: process.platform, cliDir: __dirname, env: process.env });

/** The program to start. The installed `sas` is run by Studio's own program, so that is the one; else it must be named. */
export function launchOf(words: readonly string[], at: Runtime = here()): Launch {
  const args: string[] = [];
  // An AppImage's program lies in a folder that is gone when this command ends: the AppImage itself is started.
  let exe = at.env.SAS_APP || (at.electron ? at.env.APPIMAGE || at.execPath : '');
  for (let i = 0; i < words.length; i++) {
    if (words[i] === '--no-window') args.push(...(at.platform === 'linux' ? ['--ozone-platform=headless'] : []), '--server');
    else if (words[i] === '--app' && words[i + 1]) exe = words[++i];
    else throw new Error(`start does not know '${words[i]}'. It takes --no-window and --app <Lab's program>.`);
  }
  if (!exe) throw new Error('This sas does not know where Lab is. Name its program with --app <path> or SAS_APP.');
  // In the source tree the program is plain Electron, which is told the folder of the app (this is dist/cli in it).
  if (/^electron(\.exe)?$/i.test(exe.split(/[\\/]/).pop()!)) args.unshift(path.resolve(at.cliDir, '..', '..'));
  const env = { ...at.env };
  delete env.ELECTRON_RUN_AS_NODE; // how the installed `sas` is run; Studio itself must not be
  delete env.ARGV0; // the name `sas`, by which an AppImage would take the start for this command again
  return { exe, args, env };
}

/** A command as it is typed. In Windows' consoles a backslash is a plain letter. */
const typed = (words: readonly string[]): string => words.map((word) => process.platform === 'win32' ? `"${word}"` : JSON.stringify(word)).join(' ');
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const answers = (client: ApiClient): Promise<boolean> => client.health().then(() => true, () => false);

/** Starts Studio and waits until it can work. `connect` reads the port and the token anew: they are of each start. */
export async function startApp(words: readonly string[], connect: () => ApiClient, waitMs = 90_000): Promise<Record<string, unknown>> {
  const { exe, args, env } = launchOf(words);
  if (await answers(connect())) return { running: true, started: false, message: 'Lab runs already.' };
  const child = spawn(exe, args, { env, detached: true, stdio: 'ignore', windowsHide: true });
  let ended: string | null = null;
  child.on('error', (err) => { ended = err.message; });
  child.on('exit', (code, signal) => { ended = `it ended at once (${signal ?? code})`; });
  for (const until = Date.now() + waitMs; Date.now() < until; await pause(250)) {
    if (ended !== null) throw new Error(`Lab did not start: ${ended}. To see why, run: ${typed([exe, ...args])}`);
    const engine = await connect().status().then((all) => all.engine?.ok === true, () => false);
    if (!engine) continue;
    child.unref();
    return { running: true, started: true, pid: child.pid, window: !args.includes('--server') };
  }
  child.unref();
  throw new Error(`Lab was started (process ${child.pid}) but its engine did not answer within ${waitMs / 1000} seconds. See: sas status`);
}

/** Whether Linux lists a process that has ended: in a container whose first process does not collect it, for ever. */
function ended(pid: number): boolean {
  if (process.platform !== 'linux') return false;
  try { return /^State:\s+[ZX]/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return false; }
}

/** Quits Studio as its menu does and waits until it is gone. */
export async function quitApp(client: ApiClient, waitMs = 45_000, discardUnsaved = false): Promise<Record<string, unknown>> {
  if (!await answers(client)) return { running: false, message: 'Lab does not run.' };
  const { pid, dropped } = await client.quit(discardUnsaved);
  const gone = (): boolean => { try { process.kill(pid, 0); return ended(pid); } catch (err) { return (err as NodeJS.ErrnoException).code !== 'EPERM'; } };
  for (const until = Date.now() + waitMs; Date.now() < until; await pause(100)) if (gone()) return { running: false, ...(dropped ? { dropped } : {}) };
  throw new Error('Lab still runs. It may be recording, or ask something in its window.');
}
