/**
 * Shared TypeScript-AST scanning helpers for the static contract tests
 * (`ipc-tool-coverage.test.ts`, `tool-event-contract.test.ts`).
 *
 * Precedent: scripts/generate-prereq-graph.ts. Pure functions over
 * `ts.createSourceFile` — no type checker, no Electron imports, fast enough
 * to walk all of src/main inside a test.
 */

import * as ts from 'typescript';
import * as fs from 'fs';
import * as path from 'path';

export interface UnresolvedRegistration {
  file: string;
  line: number;
  text: string;
}

export interface ScannedToolDefinition {
  name: string;
  /**
   * Declared `emits` event types. `undefined` = no `emits` property;
   * `'unresolved'` = declared but not an inline array of string literals
   * (treated as declared for ratchet purposes, skipped for value checks).
   */
  emits?: string[] | 'unresolved';
  /**
   * The explicit "emits nothing" opt-out: `emitsNone: '<why this tool changes no observable state>'` beside
   * `emits: []`. `undefined` = no `emitsNone` property; `null` = declared but not an inline string literal (never
   * accepted: the reason must be readable in the source).
   */
  emitsNone?: string | null;
  file: string;
}

/**
 * The event contract's "declares its events" test (tool-event-contract.test.ts):
 *   - a non-empty `emits` (or one that is not an inline literal array: 'unresolved') declares events, and must not
 *     carry `emitsNone`;
 *   - `emits: []` declares "emits nothing" ONLY with a non-empty string-literal `emitsNone` reason;
 *   - `emits: []` alone, `emitsNone` alone, or no `emits` at all declares nothing.
 */
export function hasDeclaredEmits(def: ScannedToolDefinition | undefined): boolean {
  if (!def || def.emits === undefined) return false;
  if (def.emitsNone !== undefined) {
    return Array.isArray(def.emits) && def.emits.length === 0 && typeof def.emitsNone === 'string' && def.emitsNone.trim().length > 0;
  }
  if (def.emits === 'unresolved') return true; // declared via const/spread
  return def.emits.length > 0;
}

/** Recursively find production .ts files (skips __tests__ and .d.ts). */
export function findTsFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (entry.name === '__tests__') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findTsFiles(full));
    else if (entry.isFile() && /\.ts$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

export function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
}

/** Same-file `const X = 'literal'` declarations, for identifier resolution. */
export function collectConstStrings(source: ts.SourceFile): Map<string, string> {
  const consts = new Map<string, string>();
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node)) {
      if (
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isStringLiteralLike(node.initializer)
      ) {
        consts.set(node.name.text, node.initializer.text);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return consts;
}

/**
 * Every `ipcMain.handle(<arg>)` channel in one source file. String-literal
 * and same-file-const channels land in `channels`; anything dynamic lands
 * in `unresolved` so the caller can fail loudly.
 */
export function collectIpcChannels(
  source: ts.SourceFile,
  channels: Set<string>,
  unresolved: UnresolvedRegistration[],
  relativeTo: string,
): void {
  const consts = collectConstStrings(source);

  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'ipcMain' &&
      node.expression.name.text === 'handle' &&
      node.arguments.length > 0
    ) {
      const arg = node.arguments[0];
      if (ts.isStringLiteralLike(arg)) {
        channels.add(arg.text);
      } else if (ts.isIdentifier(arg) && consts.has(arg.text)) {
        channels.add(consts.get(arg.text) as string);
      } else {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        unresolved.push({
          file: path.relative(relativeTo, source.fileName),
          line: line + 1,
          text: arg.getText(source),
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

/**
 * Tool definitions: object literals containing BOTH a `name` string property
 * (literal or same-file const) AND a `handler` property — the ToolDefinition
 * shape used throughout src/main/tools + workflows. Also extracts the
 * declared `emits` array when present.
 */
export function collectToolDefinitions(
  source: ts.SourceFile,
  defs: Map<string, ScannedToolDefinition>,
): void {
  const consts = collectConstStrings(source);

  function visit(node: ts.Node): void {
    if (ts.isObjectLiteralExpression(node)) {
      let toolName: string | undefined;
      let hasHandler = false;
      let emits: string[] | 'unresolved' | undefined;
      let emitsNone: string | null | undefined;
      for (const prop of node.properties) {
        const propName =
          prop.name && ts.isIdentifier(prop.name) ? prop.name.text : undefined;
        if (propName === 'handler') hasHandler = true;
        if (propName === 'name' && ts.isPropertyAssignment(prop)) {
          if (ts.isStringLiteralLike(prop.initializer)) {
            toolName = prop.initializer.text;
          } else if (ts.isIdentifier(prop.initializer)) {
            toolName = consts.get(prop.initializer.text);
          }
        }
        if (propName === 'emits' && ts.isPropertyAssignment(prop)) {
          if (ts.isArrayLiteralExpression(prop.initializer)) {
            const values: string[] = [];
            let allLiterals = true;
            for (const el of prop.initializer.elements) {
              if (ts.isStringLiteralLike(el)) values.push(el.text);
              else allLiterals = false;
            }
            emits = allLiterals ? values : 'unresolved';
          } else {
            emits = 'unresolved';
          }
        }
        if (propName === 'emitsNone' && ts.isPropertyAssignment(prop)) {
          emitsNone = ts.isStringLiteralLike(prop.initializer) ? prop.initializer.text : null;
        }
      }
      if (toolName && hasHandler) {
        defs.set(toolName, { name: toolName, emits, ...(emitsNone !== undefined ? { emitsNone } : {}), file: source.fileName });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

/**
 * Extract a top-level `const <name> = [...]` (exported or not) whose
 * initializer is an array of string literals. Returns undefined when the
 * declaration is missing; throws when it exists but contains a non-literal
 * element (the caller wants literals, so dynamic entries must fail loudly).
 */
export function collectExportedStringArray(
  source: ts.SourceFile,
  name: string,
): string[] | undefined {
  let result: string[] | undefined;
  function visit(node: ts.Node): void {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer
    ) {
      // Unwrap `as const` / other assertions and satisfies expressions.
      let init: ts.Expression = node.initializer;
      while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) {
        init = init.expression;
      }
      if (ts.isArrayLiteralExpression(init)) {
        const values: string[] = [];
        for (const el of init.elements) {
          if (ts.isStringLiteralLike(el)) {
            values.push(el.text);
          } else {
            throw new Error(
              `${name} in ${source.fileName} contains a non-string-literal element: ${el.getText(source)}`,
            );
          }
        }
        result = values;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return result;
}

/**
 * Every member name of a named `interface` declaration: method signatures
 * plus property signatures (function-typed properties like
 * `settings: PluginSettingsStore` count — the host-coverage ledger
 * classifies capabilities, and a capability can be exposed either way).
 * Optional members (`readMidiNotes?`) are included. Nested type-literal
 * properties are NOT descended into — only the interface's own members.
 */
export function collectInterfaceMethods(
  source: ts.SourceFile,
  interfaceName: string,
): Set<string> {
  const members = new Set<string>();
  function visit(node: ts.Node): void {
    if (
      ts.isInterfaceDeclaration(node) &&
      node.name.text === interfaceName
    ) {
      for (const member of node.members) {
        if (
          (ts.isMethodSignature(member) || ts.isPropertySignature(member)) &&
          member.name &&
          (ts.isIdentifier(member.name) || ts.isStringLiteralLike(member.name))
        ) {
          members.add(member.name.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return members;
}

/**
 * The DomainEventType universe, extracted from domain-events.ts: every
 * `type X = BaseDomainEvent<'<event:type>', …>` alias's first type argument.
 */
export function collectDomainEventTypes(source: ts.SourceFile): Set<string> {
  const types = new Set<string>();
  function visit(node: ts.Node): void {
    if (
      ts.isTypeAliasDeclaration(node) &&
      ts.isTypeReferenceNode(node.type) &&
      ts.isIdentifier(node.type.typeName) &&
      node.type.typeName.text === 'BaseDomainEvent' &&
      node.type.typeArguments &&
      node.type.typeArguments.length >= 1
    ) {
      const first = node.type.typeArguments[0];
      if (ts.isLiteralTypeNode(first) && ts.isStringLiteralLike(first.literal)) {
        types.add(first.literal.text);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return types;
}
