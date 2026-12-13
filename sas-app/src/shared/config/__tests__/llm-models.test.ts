/**
 * The registry in src/shared/config/llm-models.ts is the ONLY place in
 * sas-app that may name a Gemini model. Both legacy import paths must
 * resolve to the same object.
 */
import * as fs from 'fs';
import * as path from 'path';
import { GEMINI_MODELS, GEMINI_THINKING, getModelsForProvider, LLM_MODELS, resolveModelId } from '../llm-models';
import * as legacyRenderer from '../../../config/llm-models';
import * as legacyMain from '../../../main/config/llm-models';

const SRC = path.resolve(__dirname, '../../..');
const REGISTRY = path.resolve(__dirname, '../llm-models.ts');
// Quoted string literals only — backtick mentions of file names like `gemini-3-shim.ts` in comments are fine.
const LITERAL = /['"](gemini|lyria)-[0-9][0-9a-z.-]*['"]/;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '__tests__' || entry.name === '__mocks__') continue;
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('LLM model registry', () => {
  it('names well-formed Gemini ids for every role', () => {
    expect(GEMINI_MODELS.BEST).toMatch(/^gemini-[0-9][0-9a-z.-]*$/);
    expect(GEMINI_MODELS.LIGHTWEIGHT).toMatch(/^gemini-[0-9][0-9a-z.-]*$/);
    expect(getModelsForProvider('gemini')).toBe(GEMINI_MODELS);
    expect(LLM_MODELS).toBe(GEMINI_MODELS);
  });

  it('resolves SDK role aliases and passes raw ids through', () => {
    expect(resolveModelId('best')).toBe(GEMINI_MODELS.BEST);
    expect(resolveModelId('BEST')).toBe(GEMINI_MODELS.BEST);
    expect(resolveModelId('default')).toBe(GEMINI_MODELS.BEST);
    expect(resolveModelId(undefined)).toBe(GEMINI_MODELS.BEST);
    expect(resolveModelId('')).toBe(GEMINI_MODELS.BEST);
    expect(resolveModelId('lightweight')).toBe(GEMINI_MODELS.LIGHTWEIGHT);
    expect(resolveModelId('fast')).toBe(GEMINI_MODELS.LIGHTWEIGHT);
    expect(resolveModelId('gemini-2.5-flash')).toBe('gemini-2.5-flash');
    expect(GEMINI_THINKING.GENERATION_DEFAULT).toBe('low');
  });

  it('is what both legacy import paths re-export', () => {
    expect(legacyRenderer.GEMINI_MODELS).toBe(GEMINI_MODELS);
    expect(legacyMain.GEMINI_MODELS).toBe(GEMINI_MODELS);
  });

  it('is the only non-test source file that spells a model id', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      if (file === REGISTRY) continue;
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (LITERAL.test(line)) offenders.push(`${path.relative(SRC, file)}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
