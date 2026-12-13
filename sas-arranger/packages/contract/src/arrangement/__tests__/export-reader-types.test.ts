/**
 * The public reader (export/reader, mirrored with the contract's export/ to
 * the public repo) never imports this package: it declares the format's
 * types itself. These assignments keep them in step — a renamed, retyped or
 * newly required field in what the contract writes fails this file's
 * typecheck. (The reader's own tests read every fixture and example.)
 */
import { describe, expect, it } from 'vitest';

import type { ExportFile, Score } from '../../../export/reader/src/types';
import type { ArrangementExportV1 } from '../../export';
import type { ExportScoreV1 } from '../../exportScore';

export const exportFitsTheReader = (e: ArrangementExportV1): ExportFile => e;
export const scoreFitsTheReader = (s: ExportScoreV1): Score => s;

describe("the public reader's types", () => {
  it('accept what the contract writes (checked by tsc)', () => {
    expect([typeof exportFitsTheReader, typeof scoreFitsTheReader]).toEqual(['function', 'function']);
  });
});
