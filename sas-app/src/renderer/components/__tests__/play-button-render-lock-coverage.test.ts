/**
 * R4.4 — Render-lock UI coverage audit (Phase 3 #6).
 *
 * The "stop-the-world" rule promises that no deck-start IPC is accepted
 * while a transition (or scene-mastering) render holds the global lock.
 * The renderer is supposed to disable every play button up-front so the
 * user doesn't see a confusing error toast — but historically the
 * disable was only applied per-component, and new Play buttons added in
 * other components were silently missed.
 *
 * This source-shape audit greps the renderer for components that render
 * a Play button (lucide `Play` icon, deck.play() call, or play handler)
 * and asserts each one consumes `useTransitionRenderState` AND wires
 * `lockState.isRendering` — or, since S-115, `lockState.blocksPlayback`
 * (true only for a render the USER started: background arrangement prep
 * steps aside when Play is pressed, so it never disables Play) — into the
 * button's `disabled` prop.
 *
 * If a future component adds a Play button without the hook, this test
 * fails and points the author at the gap. To opt out (e.g. a settings
 * preview that has its own gating), add the file path to
 * `EXCLUDE_FROM_AUDIT` with a comment explaining why.
 */

import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const componentsDir = path.join(__dirname, '..');

// Files exempt from the audit. Each entry needs a documented reason.
const EXCLUDE_FROM_AUDIT = new Set<string>([
  // ChatPanel etc — chat-side buttons that don't drive deck playback
  'ChordProgressionBar.tsx',  // Chord-preview audio, not deck playback
]);

function listComponentFiles(dir: string): string[] {
  const out: string[] = [];
  function walk(d: string): void {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__') continue;
        walk(full);
      } else if (entry.name.endsWith('.tsx')) {
        out.push(full);
      }
    }
  }
  walk(dir);
  return out;
}

interface PlayButtonHit {
  file: string;
  shortPath: string;
  source: string;
  hasUseTransitionRenderState: boolean;
  hasIsRenderingInDisabled: boolean;
}

function detectPlayButtonComponent(file: string): PlayButtonHit | null {
  const source = fs.readFileSync(file, 'utf-8');
  // Heuristic: a "play button component" is one that BOTH:
  //   - calls deck.play / playScene / playTransition / handlePlayPause / deckPlay
  //   - renders a <button> tag (i.e. has its own clickable surface)
  const callsPlay = /\b(deck\.play|playScene|playTransition|handlePlayPause|deckPlay)\b/.test(source);
  const hasButton = /<button/.test(source);
  if (!callsPlay || !hasButton) return null;

  const shortPath = path.relative(componentsDir, file);
  if (EXCLUDE_FROM_AUDIT.has(shortPath)) return null;

  return {
    file,
    shortPath,
    source,
    hasUseTransitionRenderState: /useTransitionRenderState\s*\(/.test(source),
    hasIsRenderingInDisabled: /\.(isRendering|blocksPlayback)\b/.test(source),
  };
}

describe('R4.4 — every Play-button component disables during render lock (Phase 3 #6)', () => {
  const components = listComponentFiles(componentsDir);
  const hits = components
    .map(detectPlayButtonComponent)
    .filter((h): h is PlayButtonHit => h !== null);

  it('audit detected at least the known Play-button components', () => {
    // Sanity: the heuristic must be picking SOMETHING up. If this drops to
    // zero, the regex stopped matching (and the rest of the audit would
    // pass vacuously).
    const detected = hits.map((h) => h.shortPath);
    expect(detected).toEqual(
      expect.arrayContaining([
        'LoopWorkstation.tsx',
      ]),
    );
  });

  it.each(
    // We can't compute hits inside the it.each spread without referencing
    // the outer const — Jest evaluates the spread at describe-time, which
    // is fine because `components` is read synchronously at module load.
    hits.map((h) => [h.shortPath, h] as const)
  )('%s consumes useTransitionRenderState', (_label, hit) => {
    expect(hit.hasUseTransitionRenderState).toBe(true);
  });

  it.each(
    hits.map((h) => [h.shortPath, h] as const)
  )('%s wires lockState.isRendering into a disabled-style condition', (_label, hit) => {
    // We don't enforce the EXACT shape (different cards style their disable
    // differently), only that the source mentions `.isRendering` — which is
    // the only field on TransitionRenderState that gates the button.
    expect(hit.hasIsRenderingInDisabled).toBe(true);
  });
});
