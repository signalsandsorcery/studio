/**
 * Dual build of the editor package: ESM (dist/index.js, for the desktop
 * renderer's Vite and the web), CJS (dist/index.cjs, for jest / CJS tools),
 * declarations (dist/types). React and the contract stay EXTERNAL — the host
 * brings one React (bundling it would give the host two) and one contract.
 * In-repo consumers read src/ through the "source" export condition.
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
  jsx: 'automatic',
  external: ['react', 'react-dom', 'react/jsx-runtime', '@signalsandsorcery/arranger-contract'],
  logLevel: 'warning',
};
await build({ ...shared, format: 'esm', outfile: resolve(dist, 'index.js') });
await build({ ...shared, format: 'cjs', outfile: resolve(dist, 'index.cjs') });

const require = createRequire(import.meta.url);
const tsc = require.resolve('typescript/bin/tsc');
const types = spawnSync(process.execPath, [tsc, '-p', resolve(root, 'tsconfig.build.json')], { stdio: 'inherit' });
if (types.status !== 0) process.exit(types.status ?? 1);
console.log('arranger-ui: dist/index.js (ESM), dist/index.cjs (CJS), dist/types');
