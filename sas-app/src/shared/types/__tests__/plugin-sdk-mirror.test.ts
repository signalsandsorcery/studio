/**
 * @jest-environment node
 *
 * The app keeps its own copy of the SDK's types. Whatever differs between the two is a promise that only one side knows:
 * a plugin author cannot use what the host does, or the host does not hear of what the SDK promises. So every exported
 * type is compared, member by member and without the comments. What only the host has stands here with its reason, and a
 * reason that is no longer needed is red as well.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

const APP = path.resolve(__dirname, '../plugin-sdk.types.ts');
const SDK = path.resolve(__dirname, '../../../../../sas-plugin-sdk/src/types/plugin-sdk.types.ts');

const HOST_ONLY: Record<string, string> = {
  'PluginHost.isSupported': 'comes to the SDK with its version 3.26',
  'PluginHost.getHostCapabilities': 'as above',
  'PluginHost.onHostCapabilitiesChanged': 'as above',
  HostCapabilities: 'as above',
  HostProjectKind: 'as above',
  PluginHostMethodName: 'as above',
  'CreateTrackOptions.trackIndex': 'the host itself uses it, to put a copy beside its source',
  TRACK_ONSETS_BUSY_REASONS: 'the SDK has it in its utilities',
};

/** Every exported declaration, and each member of an interface and of a union, with its text. */
function declarations(file: string): Map<string, string> {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const printer = ts.createPrinter({ removeComments: true });
  const text = (node: ts.Node): string => printer.printNode(ts.EmitHint.Unspecified, node, source).replace(/\s+/g, ' ').replace(/"/g, "'").trim();
  const found = new Map<string, string>();
  // An overload has the name of the one before it.
  const put = (name: string, value: string): void => { found.set(name, found.has(name) ? `${found.get(name)} & ${value}` : value); };
  for (const node of source.statements) {
    if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const { name } of node.exportClause.elements) put(name.text, `from ${text(node.moduleSpecifier!)}`);
      continue;
    }
    if (!ts.canHaveModifiers(node) || !ts.getModifiers(node)?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)) continue;
    const members = ts.isInterfaceDeclaration(node) ? node.members
      : ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type) ? node.type.members : undefined;
    if (members) {
      const name = (node as ts.InterfaceDeclaration | ts.TypeAliasDeclaration).name.text;
      put(name, ts.isInterfaceDeclaration(node) ? (node.heritageClauses ?? []).map(text).join() : '');
      for (const member of members) put(`${name}.${member.name?.getText(source) ?? '[]'}`, text(member));
    } else if (ts.isTypeAliasDeclaration(node) && ts.isUnionTypeNode(node.type)) {
      put(node.name.text, 'one of');
      for (const one of node.type.types) put(`${node.name.text} | ${text(one)}`, '');
    } else if (ts.isVariableStatement(node)) {
      for (const one of node.declarationList.declarations) put(one.name.getText(source), text(one));
    } else {
      put((node as ts.DeclarationStatement).name!.getText(source), text(node));
    }
  }
  return found;
}

/** `Type.member` and `Type | 'one'` belong to `Type`. */
const typeOf = (name: string): string => name.split(/\.| \| /)[0];

describe('the app\'s copy of the SDK types', () => {
  const app = declarations(APP);
  const sdk = declarations(SDK);
  const fromSdk = (name: string): boolean => app.get(typeOf(name)) === "from '@signalsandsorcery/plugin-sdk'";
  const reasonFor = (name: string): string | undefined => [name, typeOf(name)].find((one) => one in HOST_ONLY);

  it('reads both files', () => {
    for (const all of [app, sdk]) {
      expect(all.size).toBeGreaterThan(1000);
      expect(all.get('PluginHost.setTrackVolume')).toContain('volume: number');
      expect(all.has("PluginErrorCode | 'NOT_OWNED'")).toBe(true);
    }
  });

  it('has everything the SDK promises', () => {
    expect([...sdk.keys()].filter((name) => !app.has(name) && !fromSdk(name))).toEqual([]);
  });

  it('has nothing the SDK does not know, except what is listed here with its reason', () => {
    expect([...app.keys()].filter((name) => !sdk.has(name) && !reasonFor(name))).toEqual([]);
  });

  it('says the same of each', () => {
    const differ = [...app].filter(([name, value]) => sdk.has(name) && !fromSdk(name) && sdk.get(name) !== value);
    expect(differ.map(([name, value]) => ({ name, app: value, sdk: sdk.get(name) }))).toEqual([]);
  });

  it('lists no reason that is no longer needed', () => {
    const needed = new Set([...app.keys()].filter((name) => !sdk.has(name)).map(reasonFor));
    expect(Object.keys(HOST_ONLY).filter((name) => !needed.has(name))).toEqual([]);
  });
});
