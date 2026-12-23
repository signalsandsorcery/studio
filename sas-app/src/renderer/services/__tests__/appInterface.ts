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
