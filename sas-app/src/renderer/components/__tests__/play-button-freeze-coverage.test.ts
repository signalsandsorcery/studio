/**
 * S-255 (Steve, D-104) — every Play button disables for the whole freeze.
 *
 * Source-shape audit, the sibling of play-button-render-lock-coverage.test.ts:
 * a component that renders a Play button (a <button> plus a deck / transport /
 * arrangement play call) must consume `useFreezeOperationState` and gate on
 * its `.busy`. Main refuses the Play anyway (FREEZE_IN_PROGRESS); this keeps
 * the visible half from regressing when a new Play button appears.
 */

import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const componentsDir = path.join(__dirname, '..');

// Same exemptions as the render-lock audit, each with its reason.
const EXCLUDE_FROM_AUDIT = new Set<string>([
  'ChordProgressionBar.tsx', // chord-preview audio, not deck playback
]);

function listComponentFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__') out.push(...listComponentFiles(full));
    } else if (entry.name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

interface Hit {
  shortPath: string;
  usesHook: boolean;
  gatesOnBusy: boolean;
}

function detect(file: string): Hit | null {
  const source = fs.readFileSync(file, 'utf-8');
  const callsPlay = /\b(deck\.play|playScene|playTransition|handlePlayPause|deckPlay)\b|\beditor\.play\(\)/.test(source);
  if (!callsPlay || !/<button/.test(source)) return null;
  const shortPath = path.relative(componentsDir, file);
  if (EXCLUDE_FROM_AUDIT.has(shortPath)) return null;
  return {
    shortPath,
    usesHook: /useFreezeOperationState\s*\(/.test(source),
    gatesOnBusy: /\bfreezeOperation\.busy\b|\bfreezeBlocksPlay\b/.test(source),
  };
}

describe('S-255 — every Play-button component disables while a freeze runs', () => {
  const hits = listComponentFiles(componentsDir)
    .map(detect)
    .filter((h): h is Hit => h !== null);

  it('detects the known Play buttons (the transport and the arranger)', () => {
    expect(hits.map((h: Hit) => h.shortPath)).toEqual(
      expect.arrayContaining(['LoopWorkstation.tsx', path.join('arranger', 'ArrangementPane.tsx')])
    );
  });

  it.each(hits.map((h: Hit) => [h.shortPath, h] as const))('%s consumes useFreezeOperationState and gates on it', (_l: string, hit: Hit) => {
    expect(hit.usesHook).toBe(true);
    expect(hit.gatesOnBusy).toBe(true);
  });
});
