/**
 * @jest-environment node
 *
 * S-747 (sas-engine-core S-743, s746-guard-followups 34da0d2e): the core's `DATABASE_FILE_REFUSED` (a file whose first
 * 16 bytes are the SQLite header, given where audio is expected) is named in plain words and is never retryable, at
 * every mapping site the app has for it:
 *   - the detector (`databaseFileRefused`): the imports' RPC error (`errorCode` + `details.path`) and the loads'
 *     `success: false` result (`errorCode` + `errorMessage`);
 *   - core-project-session `describeOpenFailure`;
 *   - core-intents `coreWriteFailure` (every core write's failure: freezeSwap's lane, the intents);
 *   - core-tool-result `coreFailureResult` (the tools' envelope of a failed core write);
 *   - next-steps-engine `engineFailureRemediation` (the one engine-failure mapping).
 * The hosting paths (asWriteResult / coreFailure: audio.import, audio.addClip, the sampler) and the preview loads are
 * driven end to end in core-audio-clip-edit.s637, core-sample-tracks.s577 and core-sample-handlers.s577.
 */
import { describe, it, expect } from '@jest/globals';

import { DATABASE_FILE_REFUSED, DATABASE_FILE_REFUSED_MESSAGE, databaseFileRefused, databaseFileRefusedMessage } from '../database-file-refused';
import { describeOpenFailure } from '../core-project-session';
import { coreWriteFailure } from '../core-intents';
import { engineFailureRemediation } from '../next-steps-engine';
import { coreFailureResult } from '../../tools/lib/core-tool-result';

const PATH = '/Users/someone/Music/kick.wav';
/** The imports' answer (JSON-RPC -32603, `data.errorCode`, `details: {path}`), as the bridge hands it over. */
const IMPORT_ERROR = { ok: false, error: `REFUSED: ${PATH} is a database file (SQLite), never imported as audio`, errorCode: DATABASE_FILE_REFUSED, details: { path: PATH } };
/** The loads' answer (`{success: false, errorCode, errorMessage}`). */
const LOAD_ANSWER = { ok: true, data: { success: false, errorCode: DATABASE_FILE_REFUSED, errorMessage: 'REFUSED: a database file (SQLite), never read as audio' } };

describe('the detector', () => {
  it('reads both shapes, names the path when the core sent one, and ignores every other answer', () => {
    expect(databaseFileRefused(IMPORT_ERROR)).toEqual({ path: PATH });
    expect(databaseFileRefused(LOAD_ANSWER)).toEqual({});
    expect(databaseFileRefused({ ok: false, errorCode: DATABASE_FILE_REFUSED })).toEqual({});
    for (const other of [null, undefined, { ok: true, data: { success: true } }, { ok: true, data: { success: false, errorCode: 'FILE_TOO_LONG_FOR_PREVIEW' } }, { ok: false, errorCode: 'PATH_REFUSED', details: { path: PATH } }]) {
      expect(databaseFileRefused(other)).toBeNull();
    }
    expect(databaseFileRefusedMessage({ path: PATH })).toBe(`That file is a database, not audio, so it was refused. (${PATH})`);
    expect(databaseFileRefusedMessage({})).toBe(DATABASE_FILE_REFUSED_MESSAGE);
    expect(DATABASE_FILE_REFUSED_MESSAGE).toBe('That file is a database, not audio, so it was refused.');
  });
});

describe('describeOpenFailure', () => {
  it('names the code in words (not the core\'s raw message); an unknown code still falls back to it', () => {
    expect(describeOpenFailure(DATABASE_FILE_REFUSED, IMPORT_ERROR.error)).toBe(DATABASE_FILE_REFUSED_MESSAGE);
    expect(describeOpenFailure('SOMETHING_NEW', 'the raw words')).toBe('the raw words');
  });
});

describe('coreWriteFailure', () => {
  it('plain words with the path, the code and details kept, never retryable', () => {
    expect(coreWriteFailure(IMPORT_ERROR)).toEqual({
      ok: false,
      errorCode: DATABASE_FILE_REFUSED,
      error: `That file is a database, not audio, so it was refused. (${PATH})`,
      details: { path: PATH },
      retryable: false,
    });
    // even when the core marks nothing, or (defensively) marks it retryable
    expect(coreWriteFailure({ ...IMPORT_ERROR, retryable: true } as never)).toMatchObject({ retryable: false });
  });
});

describe('coreFailureResult', () => {
  it('validation_failed, database_file_refused, a fix that says a retry cannot help', () => {
    const f = coreWriteFailure(IMPORT_ERROR);
    if (f.ok) throw new Error('expected a failure');
    const r = coreFailureResult('dsl_sample_add', f, 'track');
    expect(r).toMatchObject({
      success: false,
      error: 'database_file_refused',
      changes: { coreErrorCode: DATABASE_FILE_REFUSED, coreDetails: { path: PATH } },
      remediation: { category: 'validation_failed', retryable: false, fix: expect.stringContaining('Choose an audio file') },
    });
    expect(r.message).toContain(DATABASE_FILE_REFUSED_MESSAGE);
  });
});

describe('engineFailureRemediation', () => {
  it('validation_failed and not retryable (never engine_unreachable), in the words', () => {
    expect(engineFailureRemediation(IMPORT_ERROR)).toMatchObject({ category: 'validation_failed', retryable: false, reason: DATABASE_FILE_REFUSED_MESSAGE });
    expect(engineFailureRemediation(IMPORT_ERROR, { reason: 'Adding kick.wav failed' })).toMatchObject({ category: 'validation_failed', retryable: false, reason: 'Adding kick.wav failed' });
    // a transport fault still maps as before
    expect(engineFailureRemediation({ ok: false, error: 'Not connected' })).toMatchObject({ category: 'engine_unreachable', retryable: true });
  });
});
