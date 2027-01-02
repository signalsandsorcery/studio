/**
 * The Video tab's channels. The work is in services/visual-pack/song-visuals-calls.ts, which the film tools use too.
 */
import type { SongVisualsReply } from '../../shared/sasplay/song-visuals-view';
import { userIntentHandler } from '../services/user-intent';
import { defaultSongVisualsCalls, FILM_KINDS, songVisualsCalls, songVisualsRefusal, type SongVisualsCalls, type SongVisualsDeps } from '../services/visual-pack/song-visuals-calls';

let mine: SongVisualsCalls | null = null;

export function installSongVisualsIpc(given?: SongVisualsDeps): void {
  // electron is asked for here, not at the top, so the calls above can be tested without it
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { BrowserWindow, dialog, ipcMain, shell } = require('electron') as typeof import('electron');
  const calls = (): Promise<SongVisualsCalls> => (given ? Promise.resolve((mine ??= songVisualsCalls(given))) : defaultSongVisualsCalls());
  const answer = async <T>(work: (c: SongVisualsCalls) => Promise<SongVisualsReply<T>>): Promise<SongVisualsReply<T>> => {
    try {
      return await work(await calls());
    } catch (error) {
      return songVisualsRefusal(error);
    }
  };

  ipcMain.handle('songVisuals:read', () => answer((c) => c.read()));
  ipcMain.handle('songVisuals:takeFilm', userIntentHandler('songVisuals:takeFilm', (_e, source: unknown, sceneId: unknown) => answer((c) => c.takeFilm(source, sceneId))));
  ipcMain.handle('songVisuals:layAlong', userIntentHandler('songVisuals:layAlong', () => answer((c) => c.layAlong())));
  ipcMain.handle('songVisuals:still', (_e, sceneId: unknown) => answer((c) => c.still(sceneId)));
  ipcMain.handle('songVisuals:checkAddress', () => answer((c) => c.checkAddress()));
  ipcMain.handle('songVisuals:frame', (_e, film: unknown, atMs: unknown) => answer((c) => c.frame(film, atMs)));
  ipcMain.handle('songVisuals:change', userIntentHandler('songVisuals:change', (_e, change: unknown) => answer((c) => c.change(change))));
  ipcMain.handle('songVisuals:forget', userIntentHandler('songVisuals:forget', () => answer((c) => c.forget())));
  ipcMain.handle('songVisuals:stop', () => answer((c) => c.stop()));
  ipcMain.handle('songVisuals:chooseFilm', async (): Promise<SongVisualsReply<string | null>> => {
    try {
      const options: Electron.OpenDialogOptions = { title: 'Choose the film of this song', buttonLabel: 'Choose', properties: ['openFile'], filters: [{ name: 'Films', extensions: [...FILM_KINDS] }] };
      const window = BrowserWindow.getFocusedWindow();
      const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
      return { ok: true, data: picked.canceled || picked.filePaths.length === 0 ? null : picked.filePaths[0] };
    } catch (error) {
      return songVisualsRefusal(error);
    }
  });
  ipcMain.handle('songVisuals:revealFolder', () =>
    answer(async (c) => {
      const view = await c.read();
      if (!view.ok) return view;
      const problem = await shell.openPath(view.data.packFolder);
      return problem ? { ok: false, errorCode: 'VISUALS_FAILED', error: problem } : { ok: true, data: view.data.packFolder };
    })
  );
}
