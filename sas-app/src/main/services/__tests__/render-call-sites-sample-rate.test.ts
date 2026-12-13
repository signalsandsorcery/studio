/**
 * @jest-environment node
 *
 * Guard: every whole-scene render call in src/main passes a `sampleRate`.
 *
 * 2026-09-05 incident: `export_audio` rendered through performanceDeckLoadScene
 * with no sampleRate → the engine's legacy 44.1 kHz default on a 48 kHz device.
 * The sandboxed plugins stayed prepared at 44.1 kHz when the live graph came
 * back, so live playback returned ~1.5 semitones sharp ("the whole scene is
 * out of key") until the project was reloaded, and the performance deck (no
 * resampling) was handed a mismatched file. Three more call sites had the same
 * omission. The engine now coerces every render to the device rate (a second
 * line of defence); this test keeps the app-side invariant honest so the
 * engine's loud "caller asked for another rate" log never fires in practice.
 *
 * Rule: within the call's argument block, `sampleRate` must appear — either as
 * an option literal or a spread of options that carries it (a wrapper that
 * passes `options` straight through is allow-listed by exact shape).
 */

import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '..', '..');
const CALL = /\.(sceneRenderOnly|performanceDeckLoadScene)\(/;
const PASS_THROUGH = /\.(sceneRenderOnly|performanceDeckLoadScene)\(\s*sceneId,\s*options\s*\)/;

function tsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) tsFiles(full, out);
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** The call's argument text: from the opening paren to its matching close. */
function argumentBlock(lines: string[], startLine: number): string {
  let depth = 0;
  let started = false;
  const out: string[] = [];
  for (let i = startLine; i < Math.min(lines.length, startLine + 60); i++) {
    const line = lines[i];
    out.push(line);
    for (const ch of line) {
      if (ch === '(') {
        depth += 1;
        started = true;
      } else if (ch === ')') {
        depth -= 1;
        if (started && depth === 0) return out.join('\n');
      }
    }
  }
  return out.join('\n');
}

/** `const NAME` / `let NAME` declaration block (up to 25 lines) mentions sampleRate. */
function declarationCarriesSampleRate(lines: string[], name: string): boolean {
  const decl = new RegExp(`\\b(const|let)\\s+${name}\\b`);
  const at = lines.findIndex((l) => decl.test(l));
  if (at < 0) return false;
  return /sampleRate/.test(lines.slice(at, at + 25).join('\n'));
}

describe('whole-scene render call sites pass the engine sample rate', () => {
  it('every sceneRenderOnly / performanceDeckLoadScene call carries sampleRate', () => {
    const offenders: string[] = [];
    let callSites = 0;
    for (const file of tsFiles(ROOT)) {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        const trimmed = line.trim();
        if (!CALL.test(line)) return;
        if (trimmed.startsWith('*') || trimmed.startsWith('//')) return; // doc comments
        callSites += 1;
        const block = argumentBlock(lines, i);
        const flat = block.replace(/\s+/g, ' ');
        if (PASS_THROUGH.test(flat)) return;
        if (/sampleRate/.test(block)) return;
        // Options passed as a variable: its declaration must carry the rate.
        const viaVariable = /\(\s*[^,]+,\s*([A-Za-z_$][\w$]*)\s*\)/.exec(flat);
        if (viaVariable && declarationCarriesSampleRate(lines, viaVariable[1])) return;
        offenders.push(`${path.relative(ROOT, file)}:${i + 1}`);
      });
    }
    expect(callSites).toBeGreaterThan(5); // the scan is looking at the real tree
    expect(offenders).toEqual([]);
  });
});
