/**
 * Mounts the real Web shim (browserElectronApiShim.ts) on `window.electronAPI` for a Jest test, so a test can call the
 * same API the app calls and assert what it does. The shim reads `import.meta`, which ts-jest cannot load as a module:
 * the source is transpiled here with that one expression replaced.
 *
 * `localStorage` is cleared first. The modules the shim imports (the audio engine, the plugin store) come from Jest's
 * module registry, so they are shared with the test's own imports.
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export function loadBrowserShim<Api>(seed?: () => void): Api {
  localStorage.clear();
  // What must be in storage before the shim mounts (a sign-in token, a saved project).
  seed?.();
  const win = window as unknown as Record<string, unknown>;
  delete win.electronAPI;
  delete win.__SAS_PHASE3__;
  delete win.__SAS_CLERK_GET_TOKEN__;

  const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
  const source = fs.readFileSync(shimPath, 'utf8').replace(/\bimport\.meta\b/g, '({ env: {} })');
  const { outputText } = ts.transpileModule(source, {
    fileName: shimPath,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const shimDir = path.dirname(shimPath);
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const shimRequire = (id: string): unknown => (id.startsWith('.') ? require(path.resolve(shimDir, id)) : require(id));
  const cjsModule = { exports: {} as Record<string, unknown> };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function('require', 'module', 'exports', outputText)(shimRequire, cjsModule, cjsModule.exports);
  return win.electronAPI as Api;
}
