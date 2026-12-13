/**
 * S-880 P10a (D-684): the legacy engine switch is gone from the app. Settings > Advanced > "Engine (experimental)",
 * its `engineTrial:*` IPC and the preload bridge `window.electronAPI.engineTrial` were removed; the app runs the Rust
 * core only. This guard keeps any of them from coming back:
 *
 *   1. no `ipcMain.handle('engineTrial:…')` is registered anywhere under src/main (the same AST walk as the IPC
 *      coverage ledger, so a literal or a same-file const channel is both seen);
 *   2. no production file under src/main, src/preload, src/renderer or src/shared names an `engineTrial` channel or
 *      bridge (an `ipcRenderer.invoke('engineTrial:…')` or `electronAPI.engineTrial` would need one);
 *   3. the removed modules stay removed.
 *
 * The stored electron-store keys `experimental.engineImpl` / `experimental.engineImplCheckedAt` stay on disk and are
 * ignored (leave-and-ignore, plan section 0.2): nothing here deletes or rewrites them.
 */

import * as fs from 'fs';
import * as path from 'path';
import { collectIpcChannels, findTsFiles, parse, type UnresolvedRegistration } from './helpers/ast-scan';

const SRC = path.resolve(__dirname, '..', '..');
const MAIN_DIR = path.join(SRC, 'main');

function productionFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === '__tests__' || entry.name === '__mocks__') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...productionFiles(full));
    else if (entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('S-880 P10a: no engine switch IPC', () => {
  test('no ipcMain.handle channel engineTrial:* is registered under src/main', () => {
    const channels = new Set<string>();
    const unresolved: UnresolvedRegistration[] = [];
    for (const file of findTsFiles(MAIN_DIR)) collectIpcChannels(parse(file), channels, unresolved, MAIN_DIR);
    // walker sanity: the scan saw the app's channels (an empty scan would pass vacuously)
    expect(channels.size).toBeGreaterThan(250);
    expect(channels.has('diagnostics:get-state')).toBe(true);
    expect([...channels].filter((c) => c.startsWith('engineTrial:'))).toEqual([]);
  });

  test('no production file names an engineTrial channel or bridge', () => {
    const files = ['main', 'preload', 'renderer', 'shared'].flatMap((d) => productionFiles(path.join(SRC, d)));
    expect(files.length).toBeGreaterThan(500);
    const hits = files.filter((f) => /engineTrial/.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(SRC, f));
    expect(hits).toEqual([]);
  });

  test('the switch modules stay removed', () => {
    for (const rel of [
      'main/ipc-handlers/engine-trial.ts',
      'main/services/engine-trial.ts',
      'shared/constants/engine-trial-ui.ts',
      'renderer/components/Settings/EngineTrialSection.tsx',
      'renderer/components/CopyToNewEngineSheet.tsx', // S-880 P10b (NIT-2): no caller was left
    ]) {
      expect(fs.existsSync(path.join(SRC, rel))).toBe(false);
    }
  });
});
