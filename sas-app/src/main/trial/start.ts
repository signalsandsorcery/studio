/** Takes the place of app-start.ts in a test build: runs before any file of the app's data is opened. */
import { app, dialog } from 'electron';
import * as dotenv from 'dotenv';
import * as os from 'os';
import { getConsistentUserDataPath } from '../../shared/paths';
import { withoutService } from '../../shared/audio/loops-from-words/no-service';
import { PAID } from '../../shared/audio/loops-from-words/paid';
import { startApart } from './apart';

dotenv.config(); // a folder may be named there, and the app reads it again later
if (!PAID) globalThis.fetch = withoutService(globalThis.fetch);
startApart({
  setName: (name) => app.setName(name),
  setPath: (name, folder) => app.setPath(name, folder),
  say: (title, words) => dialog.showErrorBox(title, words),
  exit: (code) => process.exit(code),
}, {
  platform: process.platform,
  homes: [os.homedir(), os.userInfo().homedir],
  own: getConsistentUserDataPath(),
  asked: process.env.ELECTRON_USER_DATA_PATH,
});
