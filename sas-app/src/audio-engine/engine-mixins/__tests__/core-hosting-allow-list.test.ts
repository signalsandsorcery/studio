/**
 * #591 (the feature census found scene_duplicate and the panels' duplicate refused on a core project): every method
 * the app sends through `coreHostingCall` (directly, or through core-plugin-hosting.ts's `facade` / `facadeRead`) is
 * on CORE_HOSTING_WIRE_METHODS, so none is refused in the app before it reaches the core.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CORE_HOSTING_WIRE_METHODS } from '../plugin';

const SRC = path.resolve(__dirname, '../../..');
const CALL = /(?:coreHostingCall|facade|facadeRead)\(\s*(?:call,\s*)?'([a-zA-Z]+\.[a-zA-Z]+)'/g;

function sources(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== '__tests__' && e.name !== 'node_modules') sources(p, out);
    } else if (/\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

function sentMethods(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const f of [...sources(path.join(SRC, 'main')), ...sources(path.join(SRC, 'audio-engine'))]) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(CALL)) found.set(m[1], [...(found.get(m[1]) ?? []), path.relative(SRC, f).split(path.sep).join('/')]);
  }
  return found;
}

describe('the core hosting allow-list', () => {
  it('holds every method the app sends through coreHostingCall', () => {
    const sent = sentMethods();
    // the scan finds the known callers (a scan that matched nothing would pass vacuously)
    expect(sent.size).toBeGreaterThanOrEqual(30);
    expect(sent.get('scene.duplicate')).toContain('main/tools/core/core-scene-copy-handlers.ts');
    expect(sent.get('track.copyToScene')).toContain('main/services/core-plugin-hosting.ts');
    const missing = [...sent].filter(([m]) => !CORE_HOSTING_WIRE_METHODS.has(m)).map(([m, f]) => `${m} (${f.join(', ')})`);
    expect(missing).toEqual([]);
  });
});
