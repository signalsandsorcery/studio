/**
 * Dual build of the contract package: one self-contained ESM bundle
 * (dist/index.js), one CJS bundle (dist/index.cjs, for sas-app's tsc → CJS
 * main process and jest), and declarations (dist/types). In-repo consumers
 * (web, generator, the brain bundle) read src/ through the "source" export
 * condition and never need this. Cross-platform: no shell tools.
 */
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = resolve(root, 'dist');
rmSync(dist, { recursive: true, force: true });

const shared = {
  entryPoints: [resolve(root, 'src/index.ts')],
  bundle: true,
  platform: 'neutral',
  target: 'es2022',
  sourcemap: false,
  logLevel: 'warning',
};
await build({ ...shared, format: 'esm', outfile: resolve(dist, 'index.js') });
await build({ ...shared, format: 'cjs', outfile: resolve(dist, 'index.cjs') });

const require = createRequire(import.meta.url);
const tsc = require.resolve('typescript/bin/tsc');
const types = spawnSync(process.execPath, [tsc, '-p', resolve(root, 'tsconfig.build.json')], { stdio: 'inherit' });
if (types.status !== 0) process.exit(types.status ?? 1);
console.log('arranger-contract: dist/index.js (ESM), dist/index.cjs (CJS), dist/types');
