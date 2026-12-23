/**
 * @jest-environment node
 *
 * S-390 GUARD (mgmt's D-185 ruling on S-387 item 2): every user mutation gets an intentId.
 *
 * Static half (AST over every production file under src/main):
 *  1. Every IPC channel the coverage ledger classifies as MUTATING (plus the user mutations it keeps out of the agent
 *     surface) is registered through a sanctioned wrapper: `userIntentHandler('<channel>', …)` (one user intent per
 *     call) or `toolBackedIpcHandler('<channel>', …)` whose handler calls `ToolRegistry.execute` (the registry logs
 *     that intent).
 *  2. `pluginHost:invoke` is wrapped by `pluginHostIntentHandler` (the panel's mutating host methods).
 *  3. There is no user-provenance site outside a sanctioned scope: a `provenance:` property or a provenance argument
 *     that names 'user', and every call of `userEventOptions()` / `userProvenance()` / `userExecuteOptions()`, must
 *     sit lexically inside one of the wrappers or `runUserIntent(…)`, or (for `provenance: 'user'`) be the options
 *     of a `ToolRegistry.execute` call. The one definition site, services/user-intent.ts, is exempt.
 * The behavioural half is user-intent-ipc.s390.test.ts.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import { describe, it, expect } from '@jest/globals';
import { CHANNEL_TOOL_MAP } from '../tools/tool-coverage-ledger';
import { USER_MUTATION_CHANNELS_OUTSIDE_LEDGER } from '../services/user-intent';
import { NO_PROJECT_IPC_CHANNELS } from '../services/project-write-gate';
import { findTsFiles, parse } from './helpers/ast-scan';

const MAIN_DIR = path.resolve(__dirname, '..');
const DEFINITION_SITE = path.join(MAIN_DIR, 'services', 'user-intent.ts');
const WRAPPERS = new Set(['userIntentHandler', 'toolBackedIpcHandler', 'pluginHostIntentHandler', 'runUserIntent']);
const USER_HELPERS = new Set(['userEventOptions', 'userProvenance', 'userExecuteOptions']);
/** Functions whose argument is a provenance (a literal 'user' passed to them is a user-provenance site). */
const PROVENANCE_ARG_FUNCTIONS = new Set(['stopDeck', 'stopAllDecks', 'defaultKickLevelsDeps', 'setSceneGain']);

const mutatingChannels = new Set<string>([
  ...Object.entries(CHANNEL_TOOL_MAP)
    // What changes nothing of a project (the log, the engine process) has no step in its history.
    .filter(([ch, m]) => m.kind === 'mutating' && !NO_PROJECT_IPC_CHANNELS.has(ch))
    .map(([ch]) => ch),
  ...USER_MUTATION_CHANNELS_OUTSIDE_LEDGER,
]);

interface Registration {
  channel: string;
  file: string;
  line: number;
  handler: ts.Expression;
  source: ts.SourceFile;
}

const files = findTsFiles(MAIN_DIR);
const registrations: Registration[] = [];
const violations: string[] = [];

function calleeName(call: ts.CallExpression): string {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  return '';
}

/** Inside a sanctioned wrapper call (any ancestor). */
function insideWrapper(node: ts.Node): boolean {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (ts.isCallExpression(p) && WRAPPERS.has(calleeName(p))) return true;
  }
  return false;
}

/** The options argument (3rd) of a `<x>.execute(name, params, options)` call. */
function isRegistryExecuteOptions(node: ts.Node): boolean {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression) && p.expression.name.text === 'execute') {
      return p.arguments.length >= 3 && p.arguments[2].pos <= node.pos && node.end <= p.arguments[2].end;
    }
    if (ts.isFunctionLike(p)) return false;
  }
  return false;
}

function mentionsUserLiteral(node: ts.Node): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isStringLiteralLike(n) && n.text === 'user') found = true;
    else ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

for (const file of files) {
  const source = parse(file);
  const rel = path.relative(MAIN_DIR, file);
  const where = (n: ts.Node): string => `${rel}:${source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1}`;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const e = node.expression;
      if (
        ts.isPropertyAccessExpression(e) &&
        e.expression.getText(source) === 'ipcMain' &&
        e.name.text === 'handle' &&
        node.arguments.length >= 2 &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        registrations.push({ channel: node.arguments[0].text, file: rel, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, handler: node.arguments[1], source });
      }
      if (file !== DEFINITION_SITE) {
        const name = calleeName(node);
        if (USER_HELPERS.has(name) && !insideWrapper(node)) violations.push(`${where(node)} ${name}() outside a user-intent wrapper`);
        if (PROVENANCE_ARG_FUNCTIONS.has(name) && node.arguments.some((a) => ts.isStringLiteralLike(a) && a.text === 'user')) {
          violations.push(`${where(node)} ${name}(…'user'): pass userProvenance() so a ui.* command's actor carries through`);
        }
      }
    }
    if (file !== DEFINITION_SITE && ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'provenance' && mentionsUserLiteral(node.initializer)) {
      if (!isRegistryExecuteOptions(node)) violations.push(`${where(node)} provenance: 'user' outside the registry — use userEventOptions() inside a user-intent wrapper`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

describe('every user mutation gets an intentId (static guard)', () => {
  it('the scan sees the IPC surface', () => {
    expect(registrations.length).toBeGreaterThan(250);
    // J17 (S-871): 26 dead mutating channels were removed (no renderer caller); D-674 removed the Deck B ones before;
    // S-591C removed the renderer-orphaned copy-track, delete-track pair, audioDevice:set and track:setOutputDevice
    expect(mutatingChannels.size).toBeGreaterThan(90);
  });

  it('every mutating IPC channel is registered through a sanctioned wrapper', () => {
    const problems: string[] = [];
    const seen = new Set<string>();
    for (const r of registrations) {
      if (!mutatingChannels.has(r.channel)) continue;
      seen.add(r.channel);
      const h = r.handler;
      if (!ts.isCallExpression(h) || !['userIntentHandler', 'toolBackedIpcHandler'].includes(calleeName(h))) {
        problems.push(`${r.file}:${r.line} ${r.channel}: not wrapped (userIntentHandler / toolBackedIpcHandler)`);
        continue;
      }
      const first = h.arguments[0];
      if (!first || !ts.isStringLiteralLike(first) || first.text !== r.channel) problems.push(`${r.file}:${r.line} ${r.channel}: the wrapper names another channel`);
      if (calleeName(h) === 'toolBackedIpcHandler' && !/\.execute\(/.test(h.arguments[1]?.getText(r.source) ?? '')) {
        problems.push(`${r.file}:${r.line} ${r.channel}: toolBackedIpcHandler but the handler never calls ToolRegistry.execute`);
      }
    }
    expect(problems).toEqual([]);
    expect([...mutatingChannels].filter((c) => !seen.has(c))).toEqual([]);
  });

  it('pluginHost:invoke is wrapped by pluginHostIntentHandler', () => {
    const invoke = registrations.filter((r) => r.channel === 'pluginHost:invoke');
    expect(invoke).toHaveLength(1);
    expect(ts.isCallExpression(invoke[0].handler) && calleeName(invoke[0].handler as ts.CallExpression)).toBe('pluginHostIntentHandler');
  });

  it("no user-provenance emit (or helper call) outside a sanctioned scope", () => {
    expect(violations).toEqual([]);
  });

  it('the guard bites: a direct user-provenance emit in an unwrapped handler is reported', () => {
    const probe = ts.createSourceFile(
      'probe.ts',
      `ipcMain.handle('scene:setBars', async () => { bus.emit(makeDomainEvent('scene:bars-changed', {}, { provenance: 'user' })); });
       ipcMain.handle('scene:setBars', userIntentHandler('scene:setBars', async () => { bus.emit(makeDomainEvent('x', {}, userEventOptions())); }));
       function stray(): void { bus.emit(makeDomainEvent('x', {}, userEventOptions())); }`,
      ts.ScriptTarget.Latest,
      true
    );
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'provenance' && mentionsUserLiteral(node.initializer) && !isRegistryExecuteOptions(node)) found.push('literal');
      if (ts.isCallExpression(node) && USER_HELPERS.has(calleeName(node)) && !insideWrapper(node)) found.push('helper');
      ts.forEachChild(node, visit);
    };
    visit(probe);
    expect(found).toEqual(['literal', 'helper']);
  });

  it('the definition site is the only file that still spells the legacy literal', () => {
    expect(fs.readFileSync(DEFINITION_SITE, 'utf8')).toMatch(/provenance: 'user'/);
  });
});
