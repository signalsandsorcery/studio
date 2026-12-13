/**
 * Build the sibling sas-ableton-extension and stage its installable payload
 * (manifest.json + dist/extension.cjs) into sas-app/resources/ableton-extension/.
 *
 * That payload is shipped via package.json `build.extraResources` and
 * auto-installed into Ableton's user-extension folder at runtime by
 * src/main/services/ableton-extension-installer.ts.
 *
 * Run after changing the extension:  node scripts/sync-ableton-extension.mjs
 */
import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extDir = path.resolve(appRoot, '..', 'sas-ableton-extension');
const destDir = path.join(appRoot, 'resources', 'ableton-extension');

console.log(`[sync-ableton-extension] building ${extDir}`);
execSync('npm run build', { cwd: extDir, stdio: 'inherit' });

fs.mkdirSync(path.join(destDir, 'dist'), { recursive: true });
fs.copyFileSync(path.join(extDir, 'manifest.json'), path.join(destDir, 'manifest.json'));
fs.copyFileSync(path.join(extDir, 'dist', 'extension.cjs'), path.join(destDir, 'dist', 'extension.cjs'));

console.log(`[sync-ableton-extension] staged payload → ${destDir}`);
