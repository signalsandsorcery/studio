/**
 * @jest-environment node
 *
 * The legacy `transport.setBPM` clamps an out-of-range tempo; the core's `project.setTempo` refuses it
 * (TEMPO_OUT_OF_RANGE). This guard keeps every app caller of the legacy method off a core project: it walks the main
 * process sources, and each call of `transportSetBPM(...)` must sit inside a tool whose core classification routes it to
 * a core handler (so on a core project the call never runs). A new caller outside a tool, or in a tool that runs as-is
 * on a core project, fails here.
 */
import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import { classifyToolForCore } from '../tools/tool-core-classification';

jest.mock('../../audio-engine/engine-client', () => ({ getSharedEngine: jest.fn(), onSharedEngineEvent: jest.fn() }));
jest.mock('../../music-engine/services/project-binding-service', () => ({ projectBindingService: { getCurrentProject: jest.fn(() => null) } }));

const SRC = path.resolve(__dirname, '..', '..');
/** The method's own definition and its type, not callers. */
const DEFINITIONS = new Set([path.join('audio-engine', 'engine-mixins', 'transport.ts'), path.join('audio-engine', 'bridge-interface.ts')]);

interface Call { file: string; line: number; tool: string | null }

function toolNameOf(n: ts.Node): string | null {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (!ts.isObjectLiteralExpression(p)) continue;
    let name: string | null = null;
    let handler = false;
    for (const prop of p.properties) {
      if (!prop.name || !ts.isIdentifier(prop.name)) continue;
      if (prop.name.text === 'name' && ts.isPropertyAssignment(prop) && ts.isStringLiteralLike(prop.initializer)) name = prop.initializer.text;
      if (prop.name.text === 'handler') handler = true;
    }
    if (name && handler) return name;
  }
  return null;
}

function calls(): Call[] {
  const out: Call[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!/^__(tests|test_helpers|mocks)__$/.test(e.name)) walk(full);
        continue;
      }
      if (!/\.tsx?$/.test(e.name) || /\.(test|spec)\.tsx?$/.test(e.name)) continue;
      const rel = path.relative(SRC, full);
      if (DEFINITIONS.has(rel)) continue;
      const text = fs.readFileSync(full, 'utf8');
      if (!text.includes('transportSetBPM') && !text.includes('transport.setBPM')) continue;
      const src = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true);
      const visit = (n: ts.Node): void => {
        const legacyName = ts.isStringLiteralLike(n) && n.text === 'transport.setBPM';
        const legacyCall = ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'transportSetBPM';
        if (legacyName || legacyCall) out.push({ file: rel, line: src.getLineAndCharacterOfPosition(n.getStart()).line + 1, tool: toolNameOf(n) });
        ts.forEachChild(n, visit);
      };
      visit(src);
    }
  };
  walk(SRC);
  return out;
}

describe('legacy transport.setBPM stays off a core project', () => {
  const found = calls();

  it('finds the known legacy callers (the walk works)', () => {
    expect(found.map((c) => c.tool).sort()).toEqual(expect.arrayContaining(['dsl_set_tempo', 'set_musical_context']));
  });

  it('every caller is inside a tool routed to a core handler on a core project', () => {
    const bad = found.filter((c) => {
      if (!c.tool) return true;
      const cls = classifyToolForCore(c.tool);
      return !(cls.core === 'native' && cls.route === 'core');
    });
    expect(bad).toEqual([]);
  });
});
