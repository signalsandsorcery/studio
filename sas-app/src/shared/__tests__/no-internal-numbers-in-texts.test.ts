/**
 * @jest-environment node
 *
 * A task's or decision's number means nothing to a person outside this team, nor to an agent that uses the tools.
 * It may stand in a comment, in a line of the log, and alone as a key that code compares; never inside a text, nor in
 * an error, whose details a panel gets. Held for the app, its panels and their SDK.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

const NUMBER = /\b(?:[SD]-\d{2,4}[a-z]?|KI-\d+)\b/;
const KEY = new RegExp(`^${NUMBER.source}$`);
const SRC = path.join(__dirname, '../..');
const REPO = path.join(SRC, '../..');

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return /^__(tests|mocks)__$/.test(entry.name) ? [] : sources(file);
    return /(?<!\.d|\.test|\.spec)\.tsx?$/.test(entry.name) ? [file] : [];
  });
}

/** The texts of this source that hold such a number, with their lines. */
function textsWithNumbers(name: string, source: string): string[] {
  if (!NUMBER.test(source)) return [];
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, false, name.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node, inError: boolean): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.expression.getText(file) === 'console') return;
    const text = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) || ts.isJsxText(node) ? node.text : '';
    if (NUMBER.test(text) && (inError || !KEY.test(text))) found.push(`${name}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}: ${text.trim().slice(0, 120)}`);
    const within = inError || (ts.isNewExpression(node) && /Error$/.test(node.expression.getText(file)));
    ts.forEachChild(node, (child) => visit(child, within));
  };
  visit(file, false);
  return found;
}

describe('texts that a person or an agent reads', () => {
  it('hold no number of a task or a decision', () => {
    const files = sources(SRC);
    expect(files.length).toBeGreaterThan(500);
    expect(files.flatMap((file) => textsWithNumbers(path.relative(SRC, file), fs.readFileSync(file, 'utf8')))).toEqual([]);
  });

  it('hold none in the panels and their SDK either, nor in what the SDK says has changed', () => {
    const packages = fs.readdirSync(REPO).filter((name) => /^sas-(?!app$|arranger$)/.test(name) && fs.existsSync(path.join(REPO, name, 'src')));
    expect(packages.length).toBeGreaterThan(5);
    const files = packages.flatMap((name) => sources(path.join(REPO, name, 'src')));
    expect(files.flatMap((file) => textsWithNumbers(path.relative(REPO, file), fs.readFileSync(file, 'utf8')))).toEqual([]);
    const changes = fs.readFileSync(path.join(REPO, 'sas-plugin-sdk/CHANGELOG.md'), 'utf8').split('\n');
    expect(changes.filter((line) => NUMBER.test(line))).toEqual([]);
  });

  it('are told from comments, the log and keys', () => {
    const n = ['S', '123'].join('-');
    const lines = [`// ${n}`, `console.warn('${n}: x')`, `const key = '${n}'`, `const a = 'retired (${n})'`, `const b = \`\${a} ${n}: \${a}\``, `throw new PluginError('X', 'retired', { decision: '${n}' })`];
    expect(textsWithNumbers('x.ts', lines.join('\n')).map((one) => one.split(':')[1])).toEqual(['4', '5', '6']);
  });
});
