/**
 * S-483 (doc 12 §2.2 "Finder package"): open-file requests queue until the boot is ready, then go through the opener;
 * only `.sasproject` paths are handled (anything else is left to the default handling).
 */
import * as fs from 'fs';
import * as path from 'path';

import { afterEach, describe, expect, it } from '@jest/globals';
import { _resetOpenFileForTests, makeCoreOpenFileOpener, markOpenFileReady, requestOpenFile, songFromCommandLine, type CoreOpenFileOpenerDeps } from '../core-open-file';

afterEach(() => _resetOpenFileForTests());

describe('core open-file router', () => {
  it('ignores anything that is not a project (a .sas / .sasproj is handled so its D-672 refusal is told)', () => {
    expect(requestOpenFile('/Users/x/notes.txt')).toBe(false);
    expect(requestOpenFile('/Users/x/.sasproject')).toBe(false);
    expect(requestOpenFile('/Users/x/Song.sasprojec')).toBe(false);
  });

  it('a project exported as one file is opened too, also under the name a browser gives a second download', () => {
    expect(requestOpenFile('/Users/x/Song.sasproject.zip')).toBe(true);
    expect(requestOpenFile('/Users/x/Song.sasproject (1).ZIP')).toBe(true);
    expect(requestOpenFile('/Users/x/.zip')).toBe(false);
  });

  it('a file dropped from inside a project opens the project, also from a command line', async () => {
    const opened: string[] = [];
    markOpenFileReady(async (p) => { opened.push(p); });
    expect(requestOpenFile('/m/A.sasproject/project.json')).toBe(true);
    await Promise.resolve();
    expect(opened).toEqual(['/m/A.sasproject']);
    expect(songFromCommandLine(['app', '--flag', 'A.sasproject/audio'], '/m')).toBe(path.resolve('/m', 'A.sasproject'));
  });

  it('takes the extension in any ASCII case, as the core does (ruled 2026-12-22)', () => {
    expect(requestOpenFile('/Users/x/Song.SASPROJECT')).toBe(true);
    expect(requestOpenFile('/Users/x/Song.SasProject')).toBe(true);
  });

  it('queues during launch (newest wins), then runs once ready, and directly afterwards', async () => {
    const opened: string[] = [];
    expect(requestOpenFile('/m/A.sasproject')).toBe(true);
    expect(requestOpenFile('/m/B.sasproject/')).toBe(true);
    markOpenFileReady(async (p) => {
      opened.push(p);
    });
    await Promise.resolve();
    expect(opened).toEqual(['/m/B.sasproject/']);
    requestOpenFile('/m/C.sasproject');
    await Promise.resolve();
    expect(opened).toEqual(['/m/B.sasproject/', '/m/C.sasproject']);
  });

  it('asked for while another opens: the last one waits and is open in the end; the same one twice opens once', async () => {
    const opened: string[] = [];
    let done: () => void = () => undefined;
    markOpenFileReady((p) => { opened.push(p); return new Promise((resolve) => { done = resolve; }); });
    const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
    for (const name of ['A', 'B', 'C']) requestOpenFile(`/m/${name}.sasproject`);
    expect(opened).toEqual(['/m/A.sasproject']);
    done(); await settle();
    expect(opened).toEqual(['/m/A.sasproject', '/m/C.sasproject']);
    requestOpenFile('/m/C.sasproject');
    done(); await settle();
    requestOpenFile('/m/A.sasproject');
    expect(opened.slice(2)).toEqual(['/m/A.sasproject']);
  });

  it('an opener that throws is logged, never thrown', async () => {
    const warn = console.warn;
    const seen: string[] = [];
    console.warn = (m: string): void => {
      seen.push(m);
    };
    try {
      markOpenFileReady(async () => {
        throw new Error('nope');
      });
      expect(requestOpenFile('/m/X.sasproject')).toBe(true);
      await new Promise((r) => setTimeout(r, 0));
      expect(seen.some((m) => m.includes('nope'))).toBe(true);
    } finally {
      console.warn = warn;
    }
  });
});

describe('makeCoreOpenFileOpener (re-read S-H: the index.ts wiring)', () => {
  function deps(over: Partial<CoreOpenFileOpenerDeps> = {}): CoreOpenFileOpenerDeps & { log: string[] } {
    const log: string[] = [];
    return {
      log,
      runExclusive: async (_l, fn) => {
        log.push('guard');
        return fn();
      },
      promptSave: async () => {
        log.push('prompt');
        return 'clean';
      },
      open: async (p, discardUnsaved) => {
        log.push(`open:${p}${discardUnsaved ? ' without' : ''}`);
        return { success: true };
      },
      showError: (m) => log.push(`error:${m}`),
      ...over,
    };
  }

  it('D-672: a .sas or .sasproj from Finder is refused with no prompt, no guard and no open', async () => {
    for (const p of ['/m/Old Song.sas', '/m/Old Song.sasproj', '/m/LOUD.SAS']) {
      const d = deps({ refuseLegacy: () => d.log.push('refuseLegacy') });
      await makeCoreOpenFileOpener(d)(p);
      expect(d.log).toEqual(['refuseLegacy']);
    }
    expect(requestOpenFile('/m/Old Song.sas')).toBe(true);
    expect(requestOpenFile('/m/Old Song.sasproj')).toBe(true);
  });

  it('guard, prompt, then the open', async () => {
    const d = deps();
    await makeCoreOpenFileOpener(d)('/m/A.sasproject');
    expect(d.log).toEqual(['guard', 'prompt', 'open:/m/A.sasproject']);
    const without = deps({ promptSave: async () => 'discarded' });
    await makeCoreOpenFileOpener(without)('/m/A.sasproject');
    expect(without.log).toEqual(['guard', 'open:/m/A.sasproject without']);
  });

  it('a cancelled prompt opens nothing and shows no error; a failed open shows its reason', async () => {
    const cancelled = deps({ promptSave: async () => 'cancelled' });
    await makeCoreOpenFileOpener(cancelled)('/m/A.sasproject');
    expect(cancelled.log).toEqual(['guard']);
    const failed = deps({ open: async () => ({ success: false, error: 'locked' }) });
    await makeCoreOpenFileOpener(failed)('/m/A.sasproject');
    expect(failed.log[failed.log.length - 1]).toBe('error:locked');
  });
});

describe('a song named on the command line (Windows, Linux)', () => {
  const cwd = path.resolve('/songs');

  it('is found among switches and other files, whole, from the folder of the process that named it', () => {
    const song = path.resolve('/m/My Song.sasproject');
    expect(songFromCommandLine(['Studio.exe', '--allow-file-access-from-files', song], cwd)).toBe(song);
    expect(songFromCommandLine(['Studio.exe', 'Übung.SASPROJECT'], cwd)).toBe(path.join(cwd, 'Übung.SASPROJECT'));
    expect(songFromCommandLine(['Studio.exe', 'A.sasproject', 'notes.txt', 'B.sasproject'], cwd)).toBe(path.join(cwd, 'B.sasproject'));
    // the earlier format is passed on, so its refusal is told
    expect(songFromCommandLine(['Studio.exe', 'old.sas'], cwd)).toBe(path.join(cwd, 'old.sas'));
  });

  it('is none for a plain start, a switch that names one, and a program inside such a folder', () => {
    expect(songFromCommandLine(['Studio.exe'], cwd)).toBeNull();
    expect(songFromCommandLine(['electron', '.', '--inspect=1', 'notes.txt'], cwd)).toBeNull();
    expect(songFromCommandLine(['Studio.exe', '--log=A.sasproject'], cwd)).toBeNull();
    expect(songFromCommandLine(['/m/A.sasproject'], cwd)).toBeNull();
  });

  it('the app asks at its own start and when a second start hands over its command line', () => {
    const main = fs.readFileSync(path.join(__dirname, '../../index.ts'), 'utf8');
    expect(main).toContain('openSongFromCommandLine(process.argv, process.cwd())');
    const second = main.slice(main.indexOf("app.on('second-instance'"), main.indexOf("app.on('open-file'"));
    expect(second).toContain('openSongFromCommandLine(commandLine, workingDirectory)');
    // after the lock: a start that is refused opens nothing itself
    expect(main.indexOf('openSongFromCommandLine(process.argv')).toBeGreaterThan(main.indexOf('if (!gotTheLock)'));
  });
});
