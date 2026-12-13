/**
 * @jest-environment node
 *
 * S-903 (S-871 P12 review LOW-3): on an IPC reply, `errorCode` is the ONLY code field. A write-gate refusal
 * (project-write-gate.ts refusalOf) puts words in `error` and the code in `errorCode`; a forked tool reply
 * (coreIpcViaTool) and older handlers may still put a code in `error`. A renderer that compares `error` to a code
 * cannot tell which shape it got, so a new `.error === '<literal>'` (or `!==`) in the renderer fails here: compare
 * `errorCode` instead. The entries below predate the rule; each was checked (S-871 P12 review LOW-3) and none reads a
 * gate refusal.
 */
import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const RENDERER = path.resolve(__dirname, '..');

/** file (relative to src/renderer) -> the literals it may still compare `error` with. */
const KNOWN: Readonly<Record<string, readonly string[]>> = {
  'components/ArrangerPanel.tsx': ['never_pushed', 'playback_active'], // the arranger IPC's own codes (not gated)
  'components/arranger/lyrics/LyricsTab.tsx': ['no_change'], // a tool reply (error = code, unchanged)
  'components/ProjectSelector.tsx': ['Open cancelled'], // a dialog's words, not a code
  'pages/WorkstationPage.tsx': ['Save cancelled', 'Open cancelled'], // a dialog's words, not a code
  'hooks/useVoiceControl.ts': ['network', 'aborted'], // a SpeechRecognition event, not an IPC reply
};

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (name === '__tests__' || name === 'node_modules') continue;
    if (fs.statSync(p).isDirectory()) out.push(...sources(p));
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

describe('IPC replies: errorCode is the only code field (S-903 LOW-3)', () => {
  it('the renderer compares `error` with no new literal', () => {
    const found: string[] = [];
    // (a `typeof x.error === 'string'` check is not a code comparison)
    const compare = /(?<!typeof\s+[\w$.?]*)\.error\s*[!=]==?\s*(['"`])([^'"`]*)\1/g;
    for (const file of sources(RENDERER)) {
      const rel = path.relative(RENDERER, file).split(path.sep).join('/');
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(compare)) {
        if (!(KNOWN[rel] ?? []).includes(m[2])) found.push(`${rel}: .error vs '${m[2]}' (compare errorCode instead)`);
      }
    }
    expect(found).toEqual([]);
  });

  it('the guard sees a comparison (it is not vacuous)', () => {
    const text = fs.readFileSync(path.join(RENDERER, 'components/ArrangerPanel.tsx'), 'utf8');
    expect(text).toMatch(/\.error\s*===\s*'never_pushed'/);
  });
});
