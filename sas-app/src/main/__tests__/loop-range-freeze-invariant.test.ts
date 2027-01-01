/**
 * @jest-environment node
 *
 * Loop markers are PLAYBACK-ONLY — HARD INVARIANT (Steve, 2026-08-21):
 * a bounced/frozen/exported track is ALWAYS the full scene length. The
 * ephemeral sub-loop window must never leak into any render path.
 *
 * Two structural guards:
 *
 * 1. No render/bounce/freeze/export/arranger module may reference the
 *    scene-loop-range-service (or the shared scene-loop-range util). Renders
 *    read length_bars from the DB and the C++ SceneRenderer bounces an
 *    explicit TimeRange(0, duration) that never consults the live transport
 *    loop window — importing the loop-range state there would be the first
 *    step of breaking the invariant.
 *
 * 2. The Edit-global transport loop range has exactly TWO writer modules:
 *    the engine-mixin definition (engine-mixins/transport.ts) and the
 *    loop-window chokepoint (ipc-handlers/loop-bars-sync.ts). Any new
 *    `transportSetLoopRange` caller elsewhere would bypass the chokepoint and silently clobber an
 *    active sub-loop (the exact drift class loop-bars-sync exists to kill).
 */

import * as fs from 'fs';
import * as path from 'path';

const SRC_ROOT = path.resolve(__dirname, '../..');

/** Recursively list .ts/.tsx files, skipping tests and type decls. */
function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      out.push(...listSourceFiles(full));
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.(test|spec)\.(ts|tsx)$/.test(entry.name) &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

function rel(file: string): string {
  return path.relative(SRC_ROOT, file).split(path.sep).join('/');
}

describe('loop markers never reach render/bounce paths', () => {
  it('render/freeze/export/arranger modules do not reference the loop-range state', () => {
    const renderModules = [
      'main/services/track-freeze-service.ts',
      'main/services/layer-render-service.ts',
      'main/services/render-cache-service.ts',
      'main/services/audio-preview-service.ts',
      'main/services/anchor-mix-service.ts',
      'main/services/scene-render-mastering-service.ts',
      'main/services/transition-designer-service.ts',
      'main/services/ableton-bundle.ts',
      'main/services/ableton-core-export.ts',
      'main/services/ableton-arrangement-bundle.ts',
      'audio-engine/engine-mixins/performance-render.ts',
      'main/tools/export-audio.ts',
      'main/tools/render-cache-tools.ts',
      // D-674: main/workflows/render-to-performance.ts was deleted with Deck B.
    ].map((p) => path.join(SRC_ROOT, p));

    const arrangerDir = path.join(SRC_ROOT, 'main/services/arranger');
    const arrangerModules = fs.existsSync(arrangerDir) ? listSourceFiles(arrangerDir) : [];

    const offenders: string[] = [];
    for (const file of [...renderModules, ...arrangerModules]) {
      // A moved/renamed render module should update this list, not skip it.
      expect(fs.existsSync(file)).toBe(true);
      const content = fs.readFileSync(file, 'utf8');
      if (/scene-loop-range/.test(content)) offenders.push(rel(file));
    }
    expect(offenders).toEqual([]);
  });

  it('the transport loop range has exactly two writer modules (the chokepoint rule)', () => {
    const ALLOWED = new Set([
      'audio-engine/engine-mixins/transport.ts', // method definitions
      'main/ipc-handlers/loop-bars-sync.ts', // applyTransportLoopWindow chokepoint
    ]);
    const offenders: string[] = [];
    for (const file of listSourceFiles(SRC_ROOT)) {
      const relPath = rel(file);
      if (ALLOWED.has(relPath)) continue;
      const content = fs.readFileSync(file, 'utf8');
      if (/transportSetLoopRange\s*\(/.test(content)) {
        offenders.push(relPath);
      }
    }
    expect(offenders).toEqual([]);
  });
});
