/** A test build is kept apart from the normal Studio: its own data folder, or it does not start. */
import * as fs from 'fs';
import * as path from 'path';
import { IDENTITY, NORMAL } from './identity';

/** What is used of Electron and the computer. */
export interface TestApp {
  setName(name: string): void;
  setPath(name: 'userData' | 'sessionData', folder: string): void;
  say(title: string, words: string): void;
  /** Ends the process at once. */
  exit(code: number): void;
}

/** Where a path really is, links followed, also when its last parts do not exist. macOS takes no notice of capitals. */
function real(file: string): string {
  const missing: string[] = [];
  for (let at = path.resolve(file); ; at = path.dirname(at)) {
    try {
      return path.join(fs.realpathSync.native(at), ...missing).toLowerCase();
    } catch {
      if (path.dirname(at) === at) return path.resolve(file).toLowerCase();
      missing.unshift(path.basename(at));
    }
  }
}
const holds = (folder: string, file: string): boolean => file === folder || file.startsWith(folder === path.sep ? folder : folder + path.sep);

/** The normal Studio's folder that `folder` is, is inside of, or contains; or null. */
export function normalFolderIn(folder: string, homes: readonly string[]): string | null {
  const here = real(folder);
  return homes.map((home) => path.join(home, 'Library', 'Application Support', NORMAL.folder)).find((normal) => holds(real(normal), here) || holds(here, real(normal))) ?? null;
}

const NOT_STARTED = 'This is a test build of Signals & Sorcery Studio, and it did not start. Nothing was changed.';

/** Gives the app its own name and folder. False when it must not start: it has said so and ended. */
export function startApart(app: TestApp, given: { platform: NodeJS.Platform; homes: readonly string[]; own: string; asked?: string }): boolean {
  const refuse = (why: string): boolean => {
    app.say(IDENTITY.displayName, `${NOT_STARTED}\n\n${why}`);
    app.exit(1);
    return false;
  };
  // Elsewhere the engine finds its folders without the home it is given, and would use the normal ones.
  if (given.platform !== 'darwin') return refuse('It can be kept apart from your normal Studio on a Mac only.');
  const folder = path.resolve(given.asked || given.own);
  // `own` is where most of the app looks, whatever Electron was asked to use.
  for (const one of [given.own, folder]) {
    const normal = normalFolderIn(one, given.homes);
    if (normal) return refuse(`The folder it would use is the one of your normal Studio: ${normal}. Start it with a folder of its own, or with none named.`);
  }
  fs.mkdirSync(folder, { recursive: true });
  app.setName(IDENTITY.folder); // names the sign-in's key in the keychain too
  app.setPath('userData', folder);
  app.setPath('sessionData', folder);
  return true;
}

/** Why a test build does not open or make a project there, or null. */
export function normalProjectRefusal(file: string, home: string): string | null {
  const folder = path.join(home, 'Music', NORMAL.projects);
  return holds(real(folder), real(file)) ? `This is a test build. It leaves the projects of your normal Studio alone (${folder}). To try one, copy it to another folder first.` : null;
}
