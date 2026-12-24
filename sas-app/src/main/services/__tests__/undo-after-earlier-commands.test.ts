/** Undo by command, sent without waiting for the command before it, takes back that command and not an older step. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ToolRegistry } from '../tool-registry';
import { EARLIER_COMMANDS_BOUND_MS } from '../caller-order';
import { IntentLog, MemoryIntentStore } from '../intent-log';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';
import type { Actor } from '../../../shared/types/actor';

const ME: Actor = { participantId: 'local:me', kind: 'agent', surface: 'cli', verified: true };
const OTHER: Actor = { ...ME, participantId: 'local:other' };

let registry: ToolRegistry;
let steps: string[];
let landed: () => void;

const tool = (name: string, handler: () => Promise<OperationResult>, extra: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name, description: name, inputSchema: { type: 'object' as const, properties: {}, required: [] }, handler, ...extra,
});
const ok = (action: string, message = 'ok'): OperationResult => ({ success: true, action, message });

beforeEach(() => {
  registry = ToolRegistry.getInstance();
  registry.clear();
  IntentLog.resetForTests(new MemoryIntentStore());
  steps = ['older'];
  const ready = new Promise<void>((resolve) => { landed = resolve; });
  // It reads before it writes, like most of them.
  registry.register(tool('rename', async () => { await ready; steps.push('rename'); return ok('rename'); }));
  registry.register(tool('look', async () => { await ready; return ok('look'); }, { readOnly: true }));
  registry.register(tool('user_undo', async () => ok('user_undo', steps.pop() ?? 'nothing')));
  registry.register(tool('plan', async () => { steps.push('plan'); return registry.execute('user_undo', {}); }));
});
afterEach(() => { jest.useRealTimers(); });

describe('Undo by command', () => {
  it('takes back what the same caller sent just before it', async () => {
    const rename = registry.execute('rename', {}, { actor: ME });
    const undo = registry.execute('user_undo', {}, { actor: ME });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(steps).toEqual(['older']);
    landed();
    expect((await rename).success).toBe(true);
    expect((await undo).message).toBe('rename');
    expect(steps).toEqual(['older']);
  });

  it('does not wait for somebody else, nor for a read, nor inside a command of its own', async () => {
    const rename = registry.execute('rename', {}, { actor: OTHER });
    const look = registry.execute('look', {}, { actor: ME });
    expect((await registry.execute('user_undo', {}, { actor: ME })).message).toBe('older');
    expect((await registry.execute('plan', {}, { actor: ME })).message).toBe('plan');
    landed();
    await Promise.all([rename, look]);
  });

  it('undoes nothing and names the command when that one runs on', async () => {
    jest.useFakeTimers();
    const rename = registry.execute('rename', {}, { actor: ME });
    const undo = registry.execute('user_undo', {}, { actor: ME });
    await jest.advanceTimersByTimeAsync(EARLIER_COMMANDS_BOUND_MS + 1);
    const answer = await undo;
    expect(answer).toMatchObject({ success: false, error: 'EARLIER_COMMAND_RUNNING', remediation: { retryable: true } });
    expect(answer.message).toContain("'rename'");
    expect(steps).toEqual(['older']);
    landed();
    await rename;
  });
});
