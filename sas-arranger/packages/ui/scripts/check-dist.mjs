/**
 * Gate for the dual build: both bundles load in plain node with the same
 * exports, React and the contract are NOT inlined (one copy each, the
 * host's), and CommonJS + bundler TypeScript consumers type-check against
 * dist/types.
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
for (const name of ['ArrangerTimeline', 'ArrangementGrid', 'Waveform', 'paintOps', 'buildTimelineModel', 'drawLanes']) {
  if (!cjs[name] || !esm[name]) throw new Error(`dist is missing ${name}`);
}
const keys = (m) => Object.keys(m).filter((k) => k !== 'default').sort().join(',');
if (keys(cjs) !== keys(esm)) throw new Error('the ESM and CJS bundles export different names');
for (const file of ['dist/index.js', 'dist/index.cjs']) {
  const text = readFileSync(resolve(root, file), 'utf8');
  if (text.includes('__SECRET_INTERNALS_DO_NOT_USE') || text.includes('react.production')) throw new Error(`${file} inlines React`);
  if (text.includes('function applyOps(')) throw new Error(`${file} inlines the contract`);
}
const tsc = require.resolve('typescript/bin/tsc');
for (const project of ['consumer-cjs', 'consumer-bundler']) {
  const run = spawnSync(process.execPath, [tsc, '-p', resolve(root, `scripts/${project}/tsconfig.json`)], { stdio: 'inherit' });
  if (run.status !== 0) throw new Error(`the ${project} consumer does not type-check against dist/types`);
}
console.log(`arranger-ui dist OK (${keys(cjs).split(',').length} exports, ESM = CJS, React + contract external, consumers type-check)`);
