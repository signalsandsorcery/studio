/**
 * The Export dialog's default destination (S-062): ~/Music/Signals & Sorcery Exports. Its own module since S-591C
 * removed the legacy export pipeline (arrangement-export-jobs.ts) it used to live in; the core export handler and the
 * dialog read it.
 */
import * as os from 'os';
import * as path from 'path';
import { IDENTITY } from '../../../shared/app-identity';

/** The default destination: ~/Music/Signals & Sorcery Exports. */
export function defaultExportFolder(): string {
  let music: string;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    music = (require('electron') as typeof import('electron')).app.getPath('music');
  } catch {
    music = path.join(os.homedir(), 'Music');
  }
  return path.join(music, IDENTITY.exports);
}
