/**
 * S-135 (S-081 #2): `--idempotency-key K` from the CLI arrives kebab-cased
 * (auto-routing rewrites unknown flags to `idempotency-key=K`), and the
 * registry read only `idempotencyKey` — so the key was ignored (a retry
 * DUPLICATED the work) and leaked into the handler as an unknown param.
 * Every spelling now counts, and the handler never sees any of them.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { ToolRegistry } from '../tool-registry';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';

jest.mock('../approval-gate', () => ({ requireToolApproval: jest.fn(async () => ({ approved: true })) }));

let runs: Array<Record<string, unknown>>;
const counter: ToolDefinition = {
  name: 'make_thing',
  description: 'makes a thing',
  inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: [] },
  handler: async (params): Promise<OperationResult> => {
    runs.push(params);
    return { success: true, action: 'make_thing', message: `made #${runs.length}`, changes: { n: runs.length } };
  },
};

describe('idempotency key spellings (S-135)', () => {
  let registry: ToolRegistry;
  beforeEach(() => {
    registry = ToolRegistry.getInstance();
    registry.clear();
    registry.register(counter);
    runs = [];
  });

  it.each([['idempotencyKey'], ['idempotency-key'], ['idempotency_key']])('%s: a retry returns the first result — the work runs once', async (spelling) => {
    const first = await registry.execute('make_thing', { name: 'Bass', [spelling]: `retry-${spelling}` });
    const second = await registry.execute('make_thing', { name: 'Bass', [spelling]: `retry-${spelling}` });
    expect(runs).toHaveLength(1);
    expect(second.changes).toEqual(first.changes);
  });

  it('the handler never sees the key, whatever the spelling', async () => {
    await registry.execute('make_thing', { name: 'Pad', 'idempotency-key': 'k-1' });
    expect(runs[0]).toEqual({ name: 'Pad' });
  });

  it('no key: every call runs', async () => {
    await registry.execute('make_thing', { name: 'Kick' });
    await registry.execute('make_thing', { name: 'Kick' });
    expect(runs).toHaveLength(2);
  });
});
