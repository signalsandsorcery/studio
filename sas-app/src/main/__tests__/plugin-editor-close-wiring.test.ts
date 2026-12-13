/**
 * Wiring guard for S-046 (D-031): every lifecycle exit closes the native
 * plugin/FX editor windows.
 *
 * Steve: "When I add a plugin, fx or synth, close the app, the plugin or fx
 * GUI remains open. [...] Also switch projects should kill the GUIs right?"
 *
 * src/main/index.ts cannot be booted under jest (single-instance lock, app
 * events), so its two call sites are pinned from the source, like
 * app-icon.test.ts does. The behaviour behind them is tested directly in
 * window-hide-on-close.test.ts and plugin-editor-lifecycle.test.ts.
 *   - macOS close (hide): hideWindowOnClose fires close-all, never awaited;
 *   - real quit: close-all runs after the save prompt (Cancel keeps the
 *     windows) and before the save and the engine stop;
 *   - 'activate' only re-shows the window: nothing re-opens an editor.
 */

import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const root = path.resolve(__dirname, '../../..');
const indexSrc = fs.readFileSync(path.join(root, 'src/main/index.ts'), 'utf8');

/** The source from `startMarker` up to (not including) `endMarker`. */
function section(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = src.indexOf(endMarker, start + startMarker.length);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe('S-046 plugin editor close wiring', () => {
  it('macOS close hides the window and fires close-all without awaiting it', () => {
    const closeHandler = section(indexSrc, "mainWindow.on('close'", '// Services already initialized');
    expect(closeHandler).toContain('hideWindowOnClose(mainWindow');
    expect(closeHandler).toContain('closeAllPluginEditors: closePluginEditorsOnHide');
    expect(closeHandler).not.toMatch(/\bawait\b/);

    const onHide = section(indexSrc, 'async function closePluginEditorsOnHide', '\n}\n');
    expect(onHide).toContain("closeAllPluginEditorsBounded('window-hide'");
  });

  it('quit closes every editor after the save prompt and before the save and the engine stop', () => {
    const beforeQuit = section(indexSrc, "app.on('before-quit'", 'app.exit(0);');
    const prompt = beforeQuit.indexOf('promptSaveIfDirty(');
    const closeAll = beforeQuit.indexOf("closeAllPluginEditorsBounded('quit'");
    const save = beforeQuit.indexOf('engine.projectSave()');
    const stop = beforeQuit.indexOf('audioEngineManager.stop()');

    expect(prompt).toBeGreaterThanOrEqual(0);
    expect(closeAll).toBeGreaterThan(prompt);
    expect(save).toBeGreaterThan(closeAll);
    expect(stop).toBeGreaterThan(closeAll);
    expect(beforeQuit).toContain('CLOSE_EDITORS_QUIT_BOUND_MS');
  });

  it("'activate' only re-shows the window and never re-opens an editor", () => {
    const activate = section(indexSrc, "app.on('activate'", '});');
    expect(activate).not.toMatch(/Editor/);
  });
});
