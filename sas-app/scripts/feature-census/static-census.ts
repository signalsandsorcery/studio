/**
 * Feature census, STATIC layer (S-591, D-879): every user-facing Studio surface, read from the source and the live
 * registries without launching the app. A scrub PR re-runs it; anything the baseline holds that the tree no longer has
 * is a lost feature (see compare.js).
 *
 * Sources, imported (not regex-scraped) wherever the module loads outside Electron:
 *  - tools: the ToolRegistry after registerAllTools() (the one registry behind HTTP, MCP, chat and the CLI), with the
 *    core ledger's class (classifyToolForCore) and the preview item that refuses it (previewLimitationForTool);
 *  - IPC channels: every `ipcMain.handle` in src/main (the AST walk the coverage gate uses) with its ledger entry;
 *  - preload API: the members of the objects passed to `contextBridge.exposeInMainWorld` (AST of src/preload/index.ts);
 *  - PluginHost methods: the SDK interface's members (AST) with the host-method ledger's entry;
 *  - panels: the builtins array of src/plugins/index.ts (AST) with each package's manifest id and name;
 *  - Settings sections: the `<CollapsibleSection title=…>` elements of the Settings window (AST);
 *  - CLI commands: the static `sas` commands, built by sas-cli's own register functions (its committed dist);
 *  - preview limitations: PREVIEW_LIMITATIONS (refused by design, so their tools are recorded, not lost).
 *
 * Pure: reads files and modules only. census.js runs it with HOME pointed at a scratch dir.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

export const CENSUS_SCHEMA = 1;

export interface ToolEntry {
  name: string;
  category: string | null;
  scope: string;
  readOnly: boolean;
  deferLoading: boolean;
  asyncJob: boolean;
  /** classifyToolForCore: 'route' (core handler), 'as-is' (runs as is on a core project) or 'unsupported'. */
  core: string;
  /** The as-is reason or the unsupported family, or null. */
  coreDetail: string | null;
  /** The preview item whose refusal names this tool, or null. */
  previewLimitation: string | null;
}

export interface IpcChannelEntry {
  channel: string;
  /** 'tool' = covered by a tool twin, 'excluded' = deliberately not agent-reachable, 'unclassified' = not in the ledger. */
  ledger: 'tool' | 'excluded' | 'unclassified';
  tools: string[];
  reason: string | null;
}

export interface HostMethodEntry {
  method: string;
  ledger: 'tool' | 'excluded' | 'unclassified';
  tools: string[];
  reason: string | null;
  previewLimitation: string | null;
}

export interface PanelEntry {
  /** The manifest import's identifier in src/plugins/index.ts (e.g. drumManifest). */
  manifestExport: string;
  /** The npm package the manifest comes from. */
  package: string;
  id: string | null;
  name: string | null;
  sortOrder: number | null;
  defaultEnabled: boolean | null;
}

export interface PreviewItemEntry {
  id: string;
  kind: string;
  title: string;
  inApp: boolean;
  tools: string[];
  routedRefusals: string[];
  hostMethods: string[];
}

export interface StaticCensus {
  schema: number;
  counts: Record<string, number>;
  tools: ToolEntry[];
  retiredTools: string[];
  ipcChannels: IpcChannelEntry[];
  preloadApi: string[];
  preloadInvokedChannels: string[];
  hostMethods: HostMethodEntry[];
  panels: PanelEntry[];
  settingsSections: string[];
  cliCommands: string[];
  previewLimitations: PreviewItemEntry[];
}

/** The repo paths the collectors read, relative to the sas-app dir. */
export const SOURCES = {
  registerAllTools: 'src/main/tools/register-all-tools.ts',
  toolRegistry: 'src/main/services/tool-registry.ts',
  coreClassification: 'src/main/tools/tool-core-classification.ts',
  ipcLedger: 'src/main/tools/tool-coverage-ledger.ts',
  hostLedger: 'src/main/tools/plugin-host-coverage-ledger.ts',
  astScan: 'src/main/__tests__/helpers/ast-scan.ts',
  mainDir: 'src/main',
  preload: 'src/preload/index.ts',
  sdkTypes: 'src/shared/types/plugin-sdk.types.ts',
  plugins: 'src/plugins/index.ts',
  settings: 'src/renderer/components/Settings.tsx',
  preview: 'src/shared/preview/preview-limitations.ts',
  cliDist: '../sas-cli/dist',
} as const;

interface RegisteredTool {
  name: string;
  category?: string;
  scope?: string;
  readOnly?: boolean;
  deferLoading?: boolean;
  asyncJob?: boolean;
}

interface CoreClass {
  core: string;
  route?: string;
  why?: string;
  family?: string;
}

interface PreviewItem {
  id: string;
  kind: string;
  title: string;
  inApp: boolean;
  tools: readonly string[];
  routedRefusals?: readonly string[];
  hostMethods?: readonly string[];
}

/** A module loaded through the running require (ts-node or ts-jest compiles the .ts). */
function load<T>(appDir: string, rel: string): T {
  // eslint-disable-next-line @typescript-eslint/no-var-requires -- the census loads the app's own modules at run time
  return require(path.join(appDir, rel)) as T;
}

function parseFile(file: string, kind: ts.ScriptKind = ts.ScriptKind.TS): ts.SourceFile {
  return ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind);
}

const byKey =
  <T>(key: (t: T) => string) =>
  (a: T, b: T): number =>
    key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;

/** Every registered tool (the registry's whole map: listTools() hides deferred, core-only and unavailable ones). */
export function collectTools(appDir: string): { tools: ToolEntry[]; retiredTools: string[] } {
  const { ToolRegistry } = load<{ ToolRegistry: { getInstance(): unknown } }>(appDir, SOURCES.toolRegistry);
  const { registerAllTools } = load<{ registerAllTools(): void }>(appDir, SOURCES.registerAllTools);
  const { classifyToolForCore, RETIRED_TOOLS } = load<{
    classifyToolForCore(name: string): CoreClass;
    RETIRED_TOOLS: Readonly<Record<string, string>>;
  }>(appDir, SOURCES.coreClassification);
  const { previewLimitationForTool } = load<{ previewLimitationForTool(name: string): { id: string } | null }>(
    appDir,
    SOURCES.preview
  );
  registerAllTools();
  const registry = ToolRegistry.getInstance() as { tools?: unknown };
  if (!(registry.tools instanceof Map)) throw new Error('ToolRegistry no longer keeps its tools in a Map: update the census');
  const tools: ToolEntry[] = [];
  for (const def of (registry.tools as Map<string, RegisteredTool>).values()) {
    const cls = classifyToolForCore(def.name);
    tools.push({
      name: def.name,
      category: def.category ?? null,
      scope: def.scope ?? 'project',
      readOnly: def.readOnly === true,
      deferLoading: def.deferLoading === true,
      asyncJob: def.asyncJob === true,
      core: cls.core === 'unsupported' ? 'unsupported' : cls.route ?? cls.core,
      coreDetail: cls.core === 'unsupported' ? cls.family ?? null : cls.why ?? null,
      previewLimitation: previewLimitationForTool(def.name)?.id ?? null,
    });
  }
  return { tools: tools.sort(byKey((t) => t.name)), retiredTools: Object.keys(RETIRED_TOOLS).sort() };
}

interface AstScan {
  findTsFiles(dir: string): string[];
  parse(file: string): ts.SourceFile;
  collectIpcChannels(source: ts.SourceFile, channels: Set<string>, unresolved: unknown[], relativeTo: string): void;
  collectInterfaceMethods(source: ts.SourceFile, name: string): Set<string>;
}

interface LedgerEntry {
  tools?: string[];
  reason?: string;
  status?: string;
}

function ledgerOf(
  key: string,
  mapped: Record<string, LedgerEntry>,
  excluded: Record<string, LedgerEntry>
): { ledger: 'tool' | 'excluded' | 'unclassified'; tools: string[]; reason: string | null } {
  if (Object.prototype.hasOwnProperty.call(mapped, key)) {
    const e = mapped[key];
    return { ledger: 'tool', tools: [...(e.tools ?? [])].sort(), reason: e.status ?? null };
  }
  if (Object.prototype.hasOwnProperty.call(excluded, key)) return { ledger: 'excluded', tools: [], reason: excluded[key].reason ?? null };
  return { ledger: 'unclassified', tools: [], reason: null };
}

/** Every `ipcMain.handle` channel in src/main, classified by the coverage ledger. */
export function collectIpcChannels(appDir: string): IpcChannelEntry[] {
  const scan = load<AstScan>(appDir, SOURCES.astScan);
  const { CHANNEL_TOOL_MAP, EXCLUDED_CHANNELS } = load<{
    CHANNEL_TOOL_MAP: Record<string, LedgerEntry>;
    EXCLUDED_CHANNELS: Record<string, LedgerEntry>;
  }>(appDir, SOURCES.ipcLedger);
  const mainDir = path.join(appDir, SOURCES.mainDir);
  const channels = new Set<string>();
  const unresolved: unknown[] = [];
  for (const file of scan.findTsFiles(mainDir)) scan.collectIpcChannels(scan.parse(file), channels, unresolved, mainDir);
  return [...channels].sort().map((channel) => ({ channel, ...ledgerOf(channel, CHANNEL_TOOL_MAP, EXCLUDED_CHANNELS) }));
}

/** The leaf members of an object literal, as dotted paths under `prefix` (functions and values alike). */
function objectLeaves(node: ts.ObjectLiteralExpression, prefix: string, out: string[]): void {
  for (const prop of node.properties) {
    let name: string | null = null;
    if ((ts.isPropertyAssignment(prop) || ts.isMethodDeclaration(prop) || ts.isShorthandPropertyAssignment(prop)) && prop.name) {
      if (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)) name = prop.name.text;
    }
    if (name === null) continue;
    const full = `${prefix}.${name}`;
    if (ts.isPropertyAssignment(prop) && ts.isObjectLiteralExpression(prop.initializer)) objectLeaves(prop.initializer, full, out);
    else out.push(full);
  }
}

/** The preload's exposed API (`<world>.<ns>.<member>`) and every channel it invokes by literal name. */
export function collectPreload(appDir: string): { api: string[]; invoked: string[] } {
  const source = parseFile(path.join(appDir, SOURCES.preload));
  const api: string[] = [];
  const invoked = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const callee = node.expression;
      const [first, second] = node.arguments;
      if (
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === 'contextBridge' &&
        callee.name.text === 'exposeInMainWorld' &&
        first !== undefined &&
        ts.isStringLiteralLike(first)
      ) {
        if (second !== undefined && ts.isObjectLiteralExpression(second)) objectLeaves(second, first.text, api);
        else api.push(first.text);
      }
      if (
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === 'ipcRenderer' &&
        ['invoke', 'send', 'sendSync'].includes(callee.name.text) &&
        first !== undefined &&
        ts.isStringLiteralLike(first)
      ) {
        invoked.add(first.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { api: [...new Set(api)].sort(), invoked: [...invoked].sort() };
}

/** Every PluginHost member (the SDK contract panels call), with the host-method ledger and the preview refusals. */
export function collectHostMethods(appDir: string, preview: PreviewItemEntry[]): HostMethodEntry[] {
  const scan = load<AstScan>(appDir, SOURCES.astScan);
  const { HOST_METHOD_TOOL_MAP, EXCLUDED_HOST_METHODS } = load<{
    HOST_METHOD_TOOL_MAP: Record<string, LedgerEntry>;
    EXCLUDED_HOST_METHODS: Record<string, LedgerEntry>;
  }>(appDir, SOURCES.hostLedger);
  const methods = scan.collectInterfaceMethods(scan.parse(path.join(appDir, SOURCES.sdkTypes)), 'PluginHost');
  return [...methods].sort().map((method) => ({
    method,
    ...ledgerOf(method, HOST_METHOD_TOOL_MAP, EXCLUDED_HOST_METHODS),
    previewLimitation: preview.find((p) => p.hostMethods.includes(method))?.id ?? null,
  }));
}

/** The panel plugins registered in src/plugins/index.ts (the `builtins` entries: manifest, sortOrder, defaultEnabled). */
export function collectPanels(appDir: string): PanelEntry[] {
  const file = path.join(appDir, SOURCES.plugins);
  const source = parseFile(file);
  const importOf = new Map<string, string>();
  for (const stmt of source.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteralLike(stmt.moduleSpecifier)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) for (const el of bindings.elements) importOf.set(el.name.text, stmt.moduleSpecifier.text);
  }
  const panels: PanelEntry[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      const props = new Map<string, ts.Expression>();
      for (const p of node.properties) if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) props.set(p.name.text, p.initializer);
      const plugin = props.get('plugin');
      const manifest = props.get('manifest');
      if (plugin && ts.isNewExpression(plugin) && manifest) {
        const ident = ts.isAsExpression(manifest) ? manifest.expression : manifest;
        const manifestExport = ts.isIdentifier(ident) ? ident.text : ident.getText(source);
        const sort = props.get('sortOrder');
        const enabled = props.get('defaultEnabled');
        panels.push({
          manifestExport,
          package: importOf.get(manifestExport) ?? '',
          id: null,
          name: null,
          sortOrder: sort && ts.isNumericLiteral(sort) ? Number(sort.text) : null,
          defaultEnabled:
            enabled?.kind === ts.SyntaxKind.TrueKeyword ? true : enabled?.kind === ts.SyntaxKind.FalseKeyword ? false : null,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (const panel of panels) {
    if (!panel.package) continue;
    try {
      // The package's built dist (the app consumes dist/): its manifest names the panel.
      // eslint-disable-next-line @typescript-eslint/no-var-requires -- a plugin package's built manifest
      const mod = require(require.resolve(panel.package, { paths: [appDir] })) as Record<string, { id?: string; displayName?: string }>;
      panel.id = mod[panel.manifestExport]?.id ?? null;
      panel.name = mod[panel.manifestExport]?.displayName ?? null;
    } catch {
      // An unbuilt package: the census still records the entry by its import; compare keys on the manifest export.
    }
  }
  return panels.sort(byKey((p) => p.manifestExport));
}

/** The Settings window's sections: each `<CollapsibleSection title=…>` (string literal, or an imported constant). */
export function collectSettingsSections(appDir: string): string[] {
  const file = path.join(appDir, SOURCES.settings);
  const source = parseFile(file, ts.ScriptKind.TSX);
  const importOf = new Map<string, string>();
  for (const stmt of source.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteralLike(stmt.moduleSpecifier)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) for (const el of bindings.elements) importOf.set(el.name.text, stmt.moduleSpecifier.text);
  }
  const titles: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(source) === 'CollapsibleSection') {
      for (const attr of node.attributes.properties) {
        if (!ts.isJsxAttribute(attr) || attr.name.getText(source) !== 'title' || !attr.initializer) continue;
        const init = attr.initializer;
        if (ts.isStringLiteral(init)) titles.push(init.text);
        else if (ts.isJsxExpression(init) && init.expression) {
          const expr = init.expression;
          if (ts.isStringLiteralLike(expr)) titles.push(expr.text);
          else if (ts.isIdentifier(expr) && importOf.has(expr.text)) {
            const spec = importOf.get(expr.text) as string;
            const mod = load<Record<string, unknown>>(path.dirname(file), spec);
            const value = mod[expr.text];
            titles.push(typeof value === 'string' ? value : `{${expr.text}}`);
          } else titles.push(`{${expr.getText(source)}}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return titles;
}

interface CommanderLike {
  commands: CommanderLike[];
  name(): string;
}

/** The static `sas` CLI commands (`group sub …`), from sas-cli's register functions; the generated per-tool ones are the tools. */
export function collectCliCommands(appDir: string): string[] {
  const dist = path.join(appDir, SOURCES.cliDist);
  const { Command } = load<{ Command: new () => CommanderLike }>(path.dirname(dist), 'node_modules/commander');
  const program = new Command();
  const files = [
    ...fs
      .readdirSync(path.join(dist, 'commands'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => path.join('commands', f)),
    'generated-commands.js',
  ].sort();
  for (const rel of files) {
    const mod = load<Record<string, unknown>>(dist, rel);
    for (const [key, fn] of Object.entries(mod)) {
      // registerGeneratedCommands builds one command per tool from a cached manifest: the tools section covers those.
      if (/^register[A-Z]\w*$/.test(key) && key !== 'registerGeneratedCommands' && typeof fn === 'function') {
        (fn as (p: CommanderLike) => void)(program);
      }
    }
  }
  const out: string[] = [];
  const walk = (cmd: CommanderLike, prefix: string): void => {
    for (const sub of cmd.commands) {
      const full = prefix ? `${prefix} ${sub.name()}` : sub.name();
      out.push(full);
      walk(sub, full);
    }
  };
  walk(program, '');
  return [...new Set(out)].sort();
}

export function collectPreview(appDir: string): PreviewItemEntry[] {
  const { PREVIEW_LIMITATIONS } = load<{ PREVIEW_LIMITATIONS: readonly PreviewItem[] }>(appDir, SOURCES.preview);
  return PREVIEW_LIMITATIONS.map((p) => ({
    id: p.id,
    kind: p.kind,
    title: p.title,
    inApp: p.inApp,
    tools: [...p.tools].sort(),
    routedRefusals: [...(p.routedRefusals ?? [])].sort(),
    hostMethods: [...(p.hostMethods ?? [])].sort(),
  })).sort(byKey((p) => p.id));
}

/** The whole static census for the sas-app dir `appDir`, every list sorted (a diffable JSON). */
export function collectStaticCensus(appDir: string): StaticCensus {
  const previewLimitations = collectPreview(appDir);
  const { tools, retiredTools } = collectTools(appDir);
  const ipcChannels = collectIpcChannels(appDir);
  const preload = collectPreload(appDir);
  const hostMethods = collectHostMethods(appDir, previewLimitations);
  const panels = collectPanels(appDir);
  const settingsSections = collectSettingsSections(appDir);
  const cliCommands = collectCliCommands(appDir);
  return {
    schema: CENSUS_SCHEMA,
    counts: {
      tools: tools.length,
      toolsDefault: tools.filter((t) => !t.deferLoading).length,
      toolsDeferred: tools.filter((t) => t.deferLoading).length,
      toolsCoreRoute: tools.filter((t) => t.core === 'core').length,
      toolsCoreAsIs: tools.filter((t) => t.core === 'as-is').length,
      toolsCoreUnsupported: tools.filter((t) => t.core === 'unsupported').length,
      toolsPreviewRefused: tools.filter((t) => t.previewLimitation !== null).length,
      retiredTools: retiredTools.length,
      ipcChannels: ipcChannels.length,
      ipcChannelsToolCovered: ipcChannels.filter((c) => c.ledger === 'tool').length,
      ipcChannelsExcluded: ipcChannels.filter((c) => c.ledger === 'excluded').length,
      preloadApi: preload.api.length,
      preloadInvokedChannels: preload.invoked.length,
      hostMethods: hostMethods.length,
      panels: panels.length,
      panelsDefaultOn: panels.filter((p) => p.defaultEnabled === true).length,
      settingsSections: settingsSections.length,
      cliCommands: cliCommands.length,
      previewLimitations: previewLimitations.length,
    },
    tools,
    retiredTools,
    ipcChannels,
    preloadApi: preload.api,
    preloadInvokedChannels: preload.invoked,
    hostMethods,
    panels,
    settingsSections,
    cliCommands,
    previewLimitations,
  };
}
