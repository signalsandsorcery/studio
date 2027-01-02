/**
 * The preload runs alone in the window's sandbox: it can load `electron` and nothing of the app. One value imported
 * from an app module makes it fail to load, and the window then has no desktop interface at all. Types are free.
 */
import { readFileSync } from 'fs';
import path from 'path';
import ts from 'typescript';

describe('the preload', () => {
  it('loads no module but electron when it runs', () => {
    const file = path.resolve(__dirname, '..', 'index.ts');
    const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    const loaded = [...outputText.matchAll(/\brequire\((['"])([^'"]+)\1\)/g)].map((found) => found[2]);
    expect(loaded.length).toBeGreaterThan(0);
    expect([...new Set(loaded)]).toEqual(['electron']);
  });
});
