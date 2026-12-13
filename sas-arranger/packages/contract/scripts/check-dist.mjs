/**
 * Gate for the dual build: both bundles load in plain node and expose the
 * same API, and a CommonJS TypeScript consumer compiled the way sas-app is
 * (module commonjs, moduleResolution node) type-checks against dist/types.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

const cjs = require(resolve(root, 'dist/index.cjs'));
const esm = await import(pathToFileURL(resolve(root, 'dist/index.js')).href);
const expected = ['applyOps', 'lowerLiteral', 'planGeometry', 'keyBetween', 'matrixToDoc', 'qnPerBar', 'loopGeometry'];
for (const name of expected) {
  if (typeof cjs[name] !== 'function') throw new Error(`dist/index.cjs is missing ${name}`);
  if (typeof esm[name] !== 'function') throw new Error(`dist/index.js is missing ${name}`);
}
const cjsKeys = Object.keys(cjs).sort().join(',');
const esmKeys = Object.keys(esm).sort().join(',');
if (cjsKeys !== esmKeys) throw new Error('the ESM and CJS bundles export different names');
if (cjs.keyBetween(null, null) !== 'a0') throw new Error('dist/index.cjs keyBetween is broken');
const { version } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
if (cjs.CONTRACT_VERSION !== version || esm.CONTRACT_VERSION !== version) {
  throw new Error(`dist CONTRACT_VERSION is not the package version ${version}: rebuild`);
}

const tsc = require.resolve('typescript/bin/tsc');
const consumer = spawnSync(process.execPath, [tsc, '-p', resolve(root, 'scripts/consumer-cjs/tsconfig.json')], {
  stdio: 'inherit',
});
if (consumer.status !== 0) throw new Error('a CommonJS consumer (sas-app style) does not type-check against dist/types');
console.log(`arranger-contract dist OK (${cjsKeys.split(',').length} exports, ESM = CJS, CJS consumer type-checks)`);
