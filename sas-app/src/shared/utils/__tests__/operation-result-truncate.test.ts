/**
 * Tests for `truncateForLLM` — the canonical envelope-aware truncator.
 * See `operation-result-truncate.ts` and C-4 in
 * `docs/chat-cli-architecture.md`.
 *
 * The chat-plugin keeps an inline copy of the same logic; if these
 * assertions ever differ from the chat-plugin's equivalent test
 * (`sas-chat-plugin/src/__tests__/agent-loop.test.ts:truncateForLLM`),
 * one of the implementations has drifted and needs a sync.
 */

import {
  truncateForLLM,
  LLM_OUTPUT_CAP,
  MAX_CANDIDATE_ITEMS,
  MAX_DB_ROWS,
} from '../operation-result-truncate';

describe('truncateForLLM', () => {
  it('returns short strings unchanged', () => {
    expect(truncateForLLM('hi')).toBe('hi');
    expect(truncateForLLM(JSON.stringify({ success: true, message: 'ok' }))).toBe(
      JSON.stringify({ success: true, message: 'ok' }),
    );
  });

  it('returns non-string inputs unchanged', () => {
    // The signature is `(s: string) => string`, but the implementation is
    // defensive — exercise the guard.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(truncateForLLM(undefined as any)).toBeUndefined();
  });

  it('preserves OperationResult metadata (success / error / remediation / clarification / nextSteps)', () => {
    const envelope = {
      success: false,
      action: 'compose_scene',
      error: 'scene not found',
      remediation: {
        category: 'scene_not_found',
        reason: 'no scene matched',
        fix: 'pick from availableScenes',
      },
      clarification: {
        question: 'Which scene?',
        options: [{ id: '1', label: 'Verse' }],
      },
      nextSteps: [
        { description: 'List scenes', cli: 'sas scene list', priority: 'primary' },
      ],
      changes: {
        // pad with bulky bytes to push over the cap
        debugBlob: 'x'.repeat(LLM_OUTPUT_CAP + 1000),
      },
    };
    const out = truncateForLLM(JSON.stringify(envelope));
    expect(out.length).toBeLessThanOrEqual(LLM_OUTPUT_CAP);
    const parsed = JSON.parse(out) as Record<string, unknown>;
    expect(parsed.success).toBe(false);
    expect(parsed.error).toBe('scene not found');
    expect(parsed.remediation).toEqual(envelope.remediation);
    expect(parsed.clarification).toEqual(envelope.clarification);
    expect(parsed.nextSteps).toEqual(envelope.nextSteps);
    // The bulky debugBlob should have been summarized.
    const changes = parsed.changes as Record<string, unknown>;
    expect(typeof changes.debugBlob).toBe('string');
    expect(changes.debugBlob).toMatch(/chars omitted from changes\.debugBlob/);
  });

  it('trims candidate arrays past MAX_CANDIDATE_ITEMS with a "+N more" sentinel', () => {
    const candidates = Array.from({ length: MAX_CANDIDATE_ITEMS + 5 }, (_, i) => ({
      id: `s${i}`,
      name: `Scene ${i}`,
      // bulk to push the envelope over the cap so trim activates
      blob: 'x'.repeat(400),
    }));
    const envelope = {
      success: false,
      action: 'scene_get',
      changes: { availableScenes: candidates },
    };
    const out = truncateForLLM(JSON.stringify(envelope));
    const parsed = JSON.parse(out) as { changes: { availableScenes: unknown[] } };
    const result = parsed.changes.availableScenes;
    expect(result.length).toBe(MAX_CANDIDATE_ITEMS + 1);
    // Each trimmed candidate keeps just identifying fields, dropping `blob`.
    for (let i = 0; i < MAX_CANDIDATE_ITEMS; i++) {
      const item = result[i] as Record<string, unknown>;
      expect(item).toHaveProperty('id', `s${i}`);
      expect(item).toHaveProperty('name', `Scene ${i}`);
      expect(item).not.toHaveProperty('blob');
    }
    expect(result[MAX_CANDIDATE_ITEMS]).toMatch(/^\[\+5 more/);
  });

  it('trims db_query rows past MAX_DB_ROWS and flags truncated=true', () => {
    // Pick row count + size so the unrtimmed envelope clears LLM_OUTPUT_CAP
    // (truncator activates) but trimming alone gets us back under so the
    // result stays parsable JSON.
    const rows = Array.from({ length: MAX_DB_ROWS + 7 }, (_, i) => ({
      id: i,
      pad: 'x'.repeat(160),
    }));
    const envelope = {
      success: true,
      action: 'db_query',
      changes: { rows, rowCount: rows.length },
    };
    const json = JSON.stringify(envelope);
    expect(json.length).toBeGreaterThan(LLM_OUTPUT_CAP);
    const out = truncateForLLM(json);
    // Trim activated; result is parsable.
    const parsed = JSON.parse(out) as { changes: { rows: unknown[]; truncated: boolean } };
    expect(parsed.changes.rows.length).toBe(MAX_DB_ROWS + 1);
    expect(parsed.changes.rows[MAX_DB_ROWS]).toMatch(/^\[\+7 more rows/);
    expect(parsed.changes.truncated).toBe(true);
  });

  it('falls back to head/tail slicing for non-OperationResult JSON', () => {
    const huge = 'A'.repeat(LLM_OUTPUT_CAP * 2);
    const out = truncateForLLM(huge);
    expect(out.length).toBeLessThan(huge.length);
    expect(out).toMatch(/truncated/);
    // Head starts with A, tail ends with A.
    expect(out.startsWith('A')).toBe(true);
    expect(out.endsWith('A')).toBe(true);
  });

  it('falls back to head/tail when an OperationResult is too big even after trimming', () => {
    // Engineer a payload where the load-bearing fields themselves blow the cap.
    const envelope = {
      success: false,
      action: 'compose_scene',
      error: 'huge: ' + 'X'.repeat(LLM_OUTPUT_CAP * 2),
      changes: {},
    };
    const json = JSON.stringify(envelope);
    expect(json.length).toBeGreaterThan(LLM_OUTPUT_CAP);
    const out = truncateForLLM(json);
    expect(out).toMatch(/truncated/);
    expect(out.length).toBeLessThan(json.length);
  });

  it('does not crash on malformed JSON — falls through to head/tail', () => {
    const malformed = '{not valid json' + 'x'.repeat(LLM_OUTPUT_CAP * 2);
    const out = truncateForLLM(malformed);
    expect(out.length).toBeLessThan(malformed.length);
    expect(out).toMatch(/truncated/);
  });

  it('treats JSON arrays as non-OperationResult (no envelope trim path)', () => {
    // Build something well past the cap so the head/tail fallback fires.
    // Arrays don't carry a `success` discriminator and shouldn't enter the
    // envelope-trim path even though they're valid JSON.
    const arr = JSON.stringify(Array.from({ length: 5000 }, (_, i) => i));
    expect(arr.length).toBeGreaterThan(LLM_OUTPUT_CAP);
    const out = truncateForLLM(arr);
    expect(out.length).toBeLessThan(arr.length);
    expect(out).toMatch(/truncated/);
  });
});

// B125: failure receipts must remain machine-readable even after structured trimming cannot fit.
describe('oversized failure receipts', () => {
  it.each([false, true])('retains typed evidence and bounds escaped diagnostics (wrapped=%s)', wrapped => {
    for (const persisted of [false, true, 'unknown']) {
      for (const applied of [false, true, 'unknown']) {
        const huge = '\u0000"\\'.repeat(5000);
        const failure = { success: false, action: 'input_set_latency', error: 'SETTINGS_COMMIT_UNCERTAIN',
          message: huge, errorDetails: { applied, persisted, reason: huge, phase: huge },
          remediation: { category: 'engine_unreachable', reason: huge, fix: huge, retryable: true },
          changes: { unsafe: true }, events: [{ type: 'mutation' }], nextSteps: [{ tool: 'retry' }] };
        const output = truncateForLLM(JSON.stringify(wrapped ? { success: true, data: failure } : failure));
        expect(output.length).toBeLessThanOrEqual(LLM_OUTPUT_CAP);
        const parsed = JSON.parse(output);
        const receipt = wrapped ? parsed.data : parsed;
        expect(receipt).toMatchObject({ success: false, action: failure.action, error: failure.error,
          errorDetails: { applied, persisted }, diagnosticsOmitted: true, remediation: { retryable: false } });
        expect(receipt.errorDetails.reason).toContain('[diagnostic omitted]');
        expect(receipt.remediation.fix).toContain('Do not replay or roll back automatically.');
        if (persisted === 'unknown') expect(receipt.remediation.fix).toContain('The durable outcome is unknown.');
        if (persisted === true) expect(receipt.remediation.fix).toContain('durably acknowledged');
        for (const key of ['changes', 'events', 'nextSteps']) expect(receipt[key]).toBeUndefined();
      }
    }
  });
  it('does not coerce malformed facts or invent a failed operation', () => {
    const huge = 'x'.repeat(10000);
    for (const errorDetails of [undefined, {}, { applied: 'false', persisted: 'unknown' },
      { applied: false, persisted: 0 }, { applied: null, persisted: false }]) {
      const output = truncateForLLM(JSON.stringify({ success: false, action: 'input_set_latency',
        errorDetails, message: huge }));
      expect(output).toContain('chars truncated');
      expect(output).not.toContain('Do not replay or roll back automatically.');
    }
    for (const success of [true, 0, 'false', null]) {
      expect(truncateForLLM(JSON.stringify({ success, action: 'input_set_latency', message: huge }))).toContain('chars truncated');
    }
  });
});

// Limited latency port: do not rewrite partial-export receipts or another tool's recovery policy.
it.each(['export_audio', 'compose_scene', 'recording_recover'])('retains existing oversized %s failure fallback', action => {
  for (const wrapped of [false, true]) {
    const failure = { success: false, action, error: 'partial export',
      message: 'x'.repeat(10000), errorDetails: { applied: true, persisted: 'unknown' },
      changes: { partial: true, receipt: 'keep-me' },
      remediation: { retryable: true, fix: 'Resume from the partial receipt.' },
      nextSteps: [{ tool: 'resume_export' }] };
    const raw = JSON.stringify(wrapped ? { success: true, data: failure } : failure);
    const expected = raw.slice(0, 2400) + '\n\n[... ' + (raw.length - 3600) + ' chars truncated ...]\n\n' + raw.slice(-1200);
    expect(truncateForLLM(raw)).toBe(expected);
    expect(truncateForLLM(raw)).not.toContain('Do not replay or roll back automatically.');
  }
});
