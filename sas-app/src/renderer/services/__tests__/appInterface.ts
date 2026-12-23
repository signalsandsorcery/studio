/** Reads the app's TypeScript interfaces, so that a test can hold the Web host to them call by call. */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const SRC = path.resolve(__dirname, '../../..');

/** Every method path of an interface, e.g. `scene.setLevel`; one of a type declared elsewhere is `name (type T)`. */
export function declaredMethods(name = 'ElectronAPI', from = 'preload/index.ts'): string[] {
  const file = path.join(SRC, from);
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true);
  const interfaces = new Map<string, ts.InterfaceDeclaration>();
  source.forEachChild((node) => { if (ts.isInterfaceDeclaration(node)) interfaces.set(node.name.text, node); });
  const out: string[] = [];
  const walk = (members: ts.NodeArray<ts.TypeElement>, prefix: string): void => {
    for (const member of members) {
      if (!member.name) continue;
      const at = prefix + member.name.getText(source).replace(/['"]/g, '');
      if (ts.isMethodSignature(member)) { out.push(at); continue; }
      if (!ts.isPropertySignature(member) || !member.type) continue;
      const { type } = member;
      if (ts.isFunctionTypeNode(type)) out.push(at);
      else if (ts.isTypeLiteralNode(type)) walk(type.members, `${at}.`);
      else if (ts.isTypeReferenceNode(type)) {
        const known = interfaces.get(type.typeName.getText(source));
        if (known) walk(known.members, `${at}.`);
        else out.push(`${at} (type ${type.typeName.getText(source)})`);
      }
    }
  };
  walk(interfaces.get(name)!.members, '');
  return out;
}

/** Calls that ask or subscribe and change nothing. A new name that fits none of these is an action. */
const READS = /^(get|is[A-Z]|has[A-Z]|list|on([A-Z]|$)|check|describe|read[A-Z]|resolve[A-Z]|can(Undo|Redo)$|status$|startTimer$|logMetric$|remove(All)?Listeners$)/;
/** The doors to the other calls. What goes through them is listed by its own name. */
const DOORS = new Set(['invoke', 'tools.execute', 'pluginHost.invoke', 'pluginHost.subscribe']);
export const isAction = (name: string): boolean => !READS.test(name.split(/[.:]/).pop()!) && !DOORS.has(name);
