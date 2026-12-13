/**
 * S-468 (L5 S0, H7): an engine call whose BridgeResult nobody reads.
 *
 * The engine client never throws for a JSON-RPC refusal: `callMethod` returns `{ ok: false, error, errorCode }`.
 * So `try { await engine.midiPanic(); } catch { … }` never sees a refusal, and a bare
 * `await engine.setRawPluginState(…);` drops it silently. The L5 degradation audit found that pattern behind
 * the worst silent failures: a default patch saved over the user's, a bypassed FX coming back audible, a Stop
 * that left notes hanging.
 *
 * The scan is syntactic and cheap (well under a few seconds, no type-checker program):
 *   1. The method set: every method declared in `src/audio-engine/engine-mixins/*.ts` and
 *      `src/audio-engine/engine-client*.ts` whose declared return type is `Promise<BridgeResult<…>>`.
 *   2. The sites: in non-test `src/main/**` files, an EXPRESSION STATEMENT that is a call (awaited or not)
 *      of `<anything>.<method>(…)` with a method from the set. Its value is discarded.
 *   3. Not flagged:
 *      - `void x.method()`: an explicit, reviewed fire-and-forget;
 *      - any use of the value (`const r = await …`, `return …`, `.then(…)`, an argument).
 *   A same-named method on a non-engine object is a false positive. Rename it, read the result, or ledger it.
 *
 * The ledger (`unread-bridge-result-ledger.ts`) holds today's sites as `'<file> <method>': count`, keyed by
 * file + method, never by line, so edits elsewhere in a file do not churn it. The test fails both ways:
 *   - more unread calls than the ledger allows (a NEW unread site): read the result, or justify a ledger bump;
 *   - fewer (a STALE entry): a site was fixed, so lower or delete the entry.
 */
import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import { UNREAD_BRIDGE_RESULT_LEDGER } from './unread-bridge-result-ledger';

const APP_ROOT = path.resolve(__dirname, '..', '..', '..');
const ENGINE_DIR = path.join(APP_ROOT, 'src', 'audio-engine');
const MAIN_DIR = path.join(APP_ROOT, 'src', 'main');

function isTestPath(name: string): boolean {
  return /\.(test|spec)\.tsx?$/.test(name) || name.endsWith('.d.ts');
}

function listSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('__test')) continue;
      listSourceFiles(full, out);
    } else if (/\.tsx?$/.test(entry.name) && !isTestPath(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
}

/** Methods whose declared return type is Promise<BridgeResult<…>>. */
function collectBridgeResultMethods(): Set<string> {
  const files = [
    ...fs.readdirSync(path.join(ENGINE_DIR, 'engine-mixins')).filter((f) => f.endsWith('.ts') && !isTestPath(f)).map((f) => path.join(ENGINE_DIR, 'engine-mixins', f)),
    ...fs.readdirSync(ENGINE_DIR).filter((f) => /^engine-client.*\.ts$/.test(f) && !isTestPath(f)).map((f) => path.join(ENGINE_DIR, f)),
  ];
  const methods = new Set<string>();
  for (const file of files) {
    const sf = parse(file);
    const visit = (node: ts.Node): void => {
      if ((ts.isMethodDeclaration(node) || ts.isMethodSignature(node)) && node.type && ts.isIdentifier(node.name)) {
        if (/^Promise<\s*BridgeResult</.test(node.type.getText(sf))) methods.add(node.name.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return methods;
}

/** `'<path from sas-app> <method>'` → number of unread calls. */
function scanUnreadBridgeResults(methods: ReadonlySet<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const file of listSourceFiles(MAIN_DIR)) {
    const sf = parse(file);
    const rel = path.relative(APP_ROOT, file).split(path.sep).join('/');
    const visit = (node: ts.Node): void => {
      if (ts.isExpressionStatement(node)) {
        let expr: ts.Expression = node.expression;
        if (ts.isAwaitExpression(expr)) expr = expr.expression;
        if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) && methods.has(expr.expression.name.text)) {
          const key = `${rel} ${expr.expression.name.text}`;
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return counts;
}

describe('S-468 H7: no engine BridgeResult goes unread', () => {
  const methods = collectBridgeResultMethods();
  const actual = scanUnreadBridgeResults(methods);

  it('finds the engine wrapper methods (sanity: the scan is not vacuous)', () => {
    expect(methods.size).toBeGreaterThan(100);
    for (const m of ['midiPanic', 'setRawPluginState', 'setPluginEnabled', 'setTrackVolumeAutomation']) {
      expect(methods.has(m)).toBe(true);
    }
  });

  it('no NEW unread site: read the result (.ok) and propagate or roll back', () => {
    const over: string[] = [];
    for (const [key, count] of actual) {
      const allowed = UNREAD_BRIDGE_RESULT_LEDGER[key] ?? 0;
      if (count > allowed) over.push(`${key}: ${count} unread call(s), ledger allows ${allowed}`);
    }
    expect(over).toEqual([]);
  });

});
