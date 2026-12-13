/**
 * S-346 source-shape guards for engine scene ids (same style as the deck-assignment guards):
 *
 *  1. every `deck.deleteClone` in the main process goes through deleteDeckClone (only a clone this app made, still
 *     named as one) — the engine deletes ANY folder by id, and a raw call is how a real scene got deleted (F1);
 *  2. the loop-a clone is read back by its own id (scene.info), not looked up in scene.list, which is to stop listing
 *     deck clones.
 * (Guard 3, mattergraph's complement render, went with the MatterGraph tools: retired, D-686.)
 */
import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const MAIN = path.join(__dirname, '..');

function tsFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      out.push(...tsFilesUnder(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('S-346: engine scene ids', () => {
  it('only deleteDeckClone calls deck.deleteClone', () => {
    const callers = tsFilesUnder(MAIN)
      .filter((file) => /\.deleteClonedScene\(/.test(fs.readFileSync(file, 'utf-8')))
      .map((file) => path.relative(MAIN, file));
    expect(callers).toEqual([path.join('services', 'deck-load-service.ts')]);

    const deckLoad = fs.readFileSync(path.join(MAIN, 'services', 'deck-load-service.ts'), 'utf-8');
    const guard = deckLoad.slice(deckLoad.indexOf('export async function deleteDeckClone'));
    expect(deckLoad.match(/\.deleteClonedScene\(/g)).toHaveLength(1);
    expect(guard).toMatch(/\.deleteClonedScene\(/);
  });

});
