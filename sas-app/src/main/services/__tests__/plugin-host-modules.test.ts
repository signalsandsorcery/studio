/** @jest-environment node */
/** In a real Node, since Jest resolves modules its own way: an installed plugin's folder has no node_modules. */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import ts from 'typescript';

const APP = path.resolve(__dirname, '../../../..');

it('gives a plugin folder the app\'s React and SDK, and nothing else, and no other folder anything', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-modules-')));
  const own = path.join(APP, 'node_modules', '.host-modules-test.js');
  try {
    const code = `const react = require('react'), sdk = require('@signalsandsorcery/plugin-sdk'), jsx = require('react/jsx-runtime');
      exports.same = [typeof react.useState, typeof jsx.jsx, sdk.TrackRow !== undefined, react === globalThis.hostReact];
      try { require('ws'); exports.more = 'found'; } catch (e) { exports.more = e.code; }`;
    for (const name of ['plugin', 'other']) {
      fs.mkdirSync(path.join(dir, name));
      fs.writeFileSync(path.join(dir, name, 'index.js'), code);
    }
    const source = fs.readFileSync(path.join(__dirname, '../plugin-host-modules.ts'), 'utf8');
    fs.writeFileSync(own, ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText);
    const script = `(async () => {
      globalThis.hostReact = require('react');
      const { giveHostModules } = require(${JSON.stringify(own)});
      giveHostModules(${JSON.stringify(path.join(dir, 'plugin'))});
      const how = [];
      for (const load of [(f) => require(f), (f) => import(require('url').pathToFileURL(f).href)]) {
        for (const name of ['plugin', 'other']) {
          try { const m = await load(${JSON.stringify(dir)} + '/' + name + '/index.js'); how.push([name, m.same, m.more]); } catch (e) { how.push([name, e.code]); }
        }
      }
      console.log(JSON.stringify(how));
    })()`;
    const out = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: APP, encoding: 'utf8', timeout: 30_000 }));
    const given = ['plugin', ['function', 'function', true, true], 'MODULE_NOT_FOUND'];
    expect(out).toEqual([given, ['other', 'MODULE_NOT_FOUND'], given, ['other', 'MODULE_NOT_FOUND']]);
  } finally {
    fs.rmSync(own, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);
