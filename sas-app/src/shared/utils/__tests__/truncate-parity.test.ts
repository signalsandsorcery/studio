/**
 * Cross-repo parity tests for `truncateForLLM`.
 *
 * Both sas-app and sas-chat-plugin ship an implementation of this
 * function (the chat-plugin's lives inline in `agent-loop.ts`; ours lives
 * in `operation-result-truncate.ts`). The "keep in sync" comment marker
 * is the contract, but it's easy to drift unnoticed.
 *
 * This test loads the shared fixture file at
 * `__fixtures__/truncate-parity-cases.json` and runs each case through
 * the canonical implementation. A mirror test lives in the chat-plugin
 * (`sas-chat-plugin/src/__tests__/truncate-parity.test.ts`) that reads
 * the same file via monorepo-relative path and exercises the chat-plugin
 * copy. If either implementation drifts, one of the suites surfaces it.
 *
 * Resolves the cross-repo parity follow-up in
 * `docs/chat-cli-architecture.md` § 2.6.
 */

import * as fs from 'fs';
import * as path from 'path';
import { truncateForLLM } from '../operation-result-truncate';

const FIXTURE_PATH = path.resolve(__dirname, '..', '__fixtures__', 'truncate-parity-cases.json');

interface PreservedPath {
  path: string;
  equals: unknown;
}

interface Invariants {
  unchanged?: boolean;
  shorterThanInput?: boolean;
  containsMarker?: string;
  startsWithFirstChar?: boolean;
  endsWithLastChar?: boolean;
  validJson?: boolean;
  preservesPath?: PreservedPath[];
}

interface ParityCase {
  name: string;
  input: string;
  padField?: string;
  padFront?: number;
  padBack?: number;
  padFiller?: string;
  invariants: Invariants;
}

interface ParityFixture {
  cap: number;
  maxCandidateItems: number;
  maxDbRows: number;
  cases: ParityCase[];
}

function buildInput(c: ParityCase): string {
  const filler = c.padFiller ?? 'x';
  const front = c.padFront ? filler.repeat(c.padFront) : '';
  const back = c.padBack ? filler.repeat(c.padBack) : '';
  if (c.padField) {
    // Replace the @@PAD@@ token inside the field with the padding.
    return c.input.replace('@@PAD@@', filler.repeat(c.padFront ?? 0));
  }
  // Replace @@PAD@@ tokens AND prepend/append padding.
  let s = c.input;
  if (s.includes('@@PAD@@')) {
    s = s.replace('@@PAD@@', filler.repeat(c.padFront ?? 0));
    return s;
  }
  return front + s + back;
}

function readPath(obj: unknown, dotted: string): unknown {
  let cur: unknown = obj;
  for (const part of dotted.split('.')) {
    if (cur == null) return undefined;
    if (Array.isArray(cur)) {
      cur = cur[Number(part)];
    } else if (typeof cur === 'object') {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

function loadFixture(): ParityFixture {
  if (!fs.existsSync(FIXTURE_PATH)) {
    throw new Error(`Truncate parity fixture missing: ${FIXTURE_PATH}`);
  }
  const raw = fs.readFileSync(FIXTURE_PATH, 'utf-8');
  return JSON.parse(raw) as ParityFixture;
}

describe('truncateForLLM parity (shared fixture)', () => {
  const fixture = loadFixture();

  it('fixture file resolves and parses', () => {
    expect(Array.isArray(fixture.cases)).toBe(true);
    expect(fixture.cases.length).toBeGreaterThan(0);
  });

  for (const c of fixture.cases) {
    it(`case: ${c.name}`, () => {
      const input = buildInput(c);
      const out = truncateForLLM(input);

      if (c.invariants.unchanged) {
        expect(out).toBe(input);
      }
      if (c.invariants.shorterThanInput) {
        expect(out.length).toBeLessThan(input.length);
      }
      if (c.invariants.containsMarker) {
        expect(out).toMatch(c.invariants.containsMarker);
      }
      if (c.invariants.startsWithFirstChar) {
        expect(out.startsWith(input[0])).toBe(true);
      }
      if (c.invariants.endsWithLastChar) {
        expect(out.endsWith(input[input.length - 1])).toBe(true);
      }
      if (c.invariants.validJson) {
        expect(() => JSON.parse(out)).not.toThrow();
      }
      if (c.invariants.preservesPath) {
        const parsed = JSON.parse(out);
        for (const p of c.invariants.preservesPath) {
          expect(readPath(parsed, p.path)).toEqual(p.equals);
        }
      }
    });
  }
});
