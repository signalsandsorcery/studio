/**
 * S-389 structural guard — "no hardcoded heuristics": the verifier and the measurement modules carry
 * NO numeric tolerance or threshold of their own; every such number lives in
 * resources/mir/thresholds-v1.json with provenance.
 *
 * Tokenises each source with the TypeScript scanner (comments and strings never count) and allows only
 * the structural literals 0 and 1 (indices, clamps to [0, 1], "at least one"). The honest render recipe
 * may hold exactly one number: its trim ceiling, a recipe PARAMETER (the engine's own default ceiling),
 * declared once as HONEST_TRIM_CEILING_DB.
 */
import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ts from 'typescript';

const MIR_DIR = path.resolve(__dirname, '..');
const GUARDED = [
  'outcome-verifier.ts',
  'outcome-spec.ts',
  'acoustic-measurements.ts',
  'structural-measurement.ts',
  'midi-measurement.ts',
  'measurement-service.ts',
  'measurement-envelope.ts',
  'measurement-store.ts',
  'thresholds.ts',
  'goal-outcome-seam.ts',
];
const TOOLS_FILE = path.resolve(__dirname, '..', '..', '..', 'tools', 'measurement-tools.ts');

function numericLiterals(file: string): Array<{ text: string; line: number }> {
  const source = fs.readFileSync(file, 'utf8');
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, source);
  const out: Array<{ text: string; line: number }> = [];
  // Template literals: `${…}` expressions are tokenised, the literal text is not. One brace-depth
  // counter per open template; the `}` that closes a substitution is rescanned as template text.
  const templates: number[] = [];
  // A `/` that cannot end an expression starts a regular expression: rescan it as one, so the
  // digits of a character class (`[0-9]`) never count.
  const expressionEnders = new Set<ts.SyntaxKind>([
    ts.SyntaxKind.Identifier,
    ts.SyntaxKind.NumericLiteral,
    ts.SyntaxKind.StringLiteral,
    ts.SyntaxKind.CloseParenToken,
    ts.SyntaxKind.CloseBracketToken,
    ts.SyntaxKind.NoSubstitutionTemplateLiteral,
    ts.SyntaxKind.TemplateTail,
    ts.SyntaxKind.ThisKeyword,
    ts.SyntaxKind.TrueKeyword,
    ts.SyntaxKind.FalseKeyword,
    ts.SyntaxKind.NullKeyword,
  ]);
  let previous: ts.SyntaxKind | null = null;
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; previous = kind, kind = scanner.scan()) {
    if ((kind === ts.SyntaxKind.SlashToken || kind === ts.SyntaxKind.SlashEqualsToken) && (previous === null || !expressionEnders.has(previous))) {
      kind = scanner.reScanSlashToken();
      continue;
    }
    if (kind === ts.SyntaxKind.TemplateHead) {
      templates.push(0);
      continue;
    }
    if (templates.length > 0 && kind === ts.SyntaxKind.OpenBraceToken) templates[templates.length - 1] += 1;
    if (templates.length > 0 && kind === ts.SyntaxKind.CloseBraceToken) {
      if (templates[templates.length - 1] === 0) {
        if (scanner.reScanTemplateToken(false) === ts.SyntaxKind.TemplateTail) templates.pop();
        continue;
      }
      templates[templates.length - 1] -= 1;
    }
    if (kind === ts.SyntaxKind.NumericLiteral || kind === ts.SyntaxKind.BigIntLiteral) {
      const line = source.slice(0, scanner.getTokenPos()).split('\n').length;
      out.push({ text: scanner.getTokenText(), line });
    }
  }
  return out;
}

describe('no tolerance / threshold literals in the verifier and measurements', () => {
  it.each(GUARDED)('%s holds only the structural literals 0 and 1', (name) => {
    const offending = numericLiterals(path.join(MIR_DIR, name)).filter((l) => l.text !== '0' && l.text !== '1');
    expect(offending).toEqual([]);
  });

  it('the tools file holds only structural literals', () => {
    const offending = numericLiterals(TOOLS_FILE).filter((l) => l.text !== '0' && l.text !== '1');
    expect(offending).toEqual([]);
  });

  it('the honest recipe declares exactly one number, its trim ceiling (a recipe parameter)', () => {
    const file = path.join(MIR_DIR, 'eval-render.ts');
    const literals = numericLiterals(file).filter((l) => l.text !== '0' && l.text !== '1');
    expect(literals.map((l) => l.text)).toEqual(['0.3']);
    const line = fs.readFileSync(file, 'utf8').split('\n')[literals[0].line - 1];
    expect(line).toMatch(/^export const HONEST_TRIM_CEILING_DB = -0\.3;$/);
  });

  it('the scanner sees through comments and strings (self-test)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's389-literals-'));
    const file = path.join(dir, 'x.ts');
    fs.writeFileSync(file, "// 1.5 in a comment\nconst a = 'say 2.5';\nconst b = `t ${3} u ${ {k: 5}.k } 4`;\nfunction f() { return 6; }\nconst r = /a[0-9]{2}/u.test(a);\nconst d = c / 7;\nconst c = 0.75;\n");
    try {
      expect(numericLiterals(file).map((l) => l.text)).toEqual(['3', '5', '6', '7', '0.75']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
