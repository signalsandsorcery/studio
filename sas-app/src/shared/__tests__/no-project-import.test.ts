/**
 * @jest-environment node
 *
 * Studio opens projects and song files; it has no "Import Project". The call by that name could only refuse, so it is
 * gone, and nothing names it any more: no menu, no button, no tool, no call of the page's own interface.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

const NAMES_IT = /importProject\b|project:import|\bimport project\b|\ba project import reported\b/i;
const SRC = path.join(__dirname, '../..');

const sources = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const file = path.join(dir, entry.name);
  if (entry.isDirectory()) return /^__(tests|mocks)__$/.test(entry.name) ? [] : sources(file);
  return /(?<!\.d)\.tsx?$/.test(entry.name) ? [file] : [];
});

/** The names and texts of a source that name it; its comments may. */
function naming(name: string, source: string): string[] {
  if (!NAMES_IT.test(source)) return [];
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, false, name.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const text = ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) || ts.isJsxText(node) ? node.text : '';
    if (NAMES_IT.test(text)) found.push(`${name}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

it('nothing offers to import a project', () => {
  const files = sources(SRC);
  for (const looked of ['main/app-menu.ts', 'main/tools/project-document-tools.ts', 'preload/index.ts']) expect(files).toContain(path.join(SRC, looked));
  expect(files.flatMap((file) => naming(path.relative(SRC, file), fs.readFileSync(file, 'utf8')))).toEqual([]);
});

it('a menu, a tool and a call that name it are found', () => {
  const lines = ['// importProject', "const menu = { label: 'Import Project…' }", "const tool = { description: `Use: import project ${1}` }", 'api.importProject()', "on('project:import')"];
  expect(naming('x.ts', lines.join('\n'))).toEqual(['x.ts:2', 'x.ts:3', 'x.ts:4', 'x.ts:5']);
});
