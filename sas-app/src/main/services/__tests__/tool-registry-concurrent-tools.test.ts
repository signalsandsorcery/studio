/**
 * ToolRegistry.execute under CONCURRENT execution of DIFFERENT tools.
 *
 * The registry is the single mutation chokepoint for UI + agents + MCP, yet
 * every prior concurrency test covered same-key idempotency only. These
 * tests interleave distinct tools with manually-controlled deferreds — no
 * timers, no races — and pin down:
 *  - result isolation between interleaved calls
 *  - AsyncLocalStorage provenance isolation (nested execute() inherits its
 *    OWN top-level call's provenance, never a concurrent sibling's)
 *  - per-call provenance stamping on relayed events
 *  - approval-gate inheritance (nested irreversible tool inside an approved
 *    composite is not re-prompted, even while an unrelated top-level
 *    irreversible call is mid-approval)
 *  - IdempotencyCache same-key concurrent executes run the handler once
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { ToolRegistry, getCurrentExecuteContext } from '../tool-registry';
import { DomainEventBus } from '../domain-event-bus';
import { makeDomainEvent, type DomainEvent } from '../../../shared/types/domain-events';
import type { ToolDefinition, OperationResult } from '../../../shared/types/tool-registry.types';

jest.mock('../approval-gate', () => ({
  requireToolApproval: jest.fn(async () => ({ approved: true })),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { requireToolApproval } = require('../approval-gate') as {
  requireToolApproval: jest.Mock;
};

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeTool(
  name: string,
  handler: (params: Record<string, unknown>) => Promise<OperationResult>,
  extra: Partial<ToolDefinition> = {},
): ToolDefinition {
  return {
    name,
    description: `Description for ${name}`,
    inputSchema: { type: 'object' as const, properties: {}, required: [] },
    handler,
    ...extra,
  };
}

/** Yield the microtask queue so a started-but-blocked execute() can advance. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('ToolRegistry concurrent execution of different tools', () => {
  let registry: ToolRegistry;

  beforeEach(() => {
    registry = ToolRegistry.getInstance();
    registry.clear();
    requireToolApproval.mockClear();
    requireToolApproval.mockImplementation(async () => ({ approved: true }));
  });

  it('interleaved calls return their own results, not a sibling\'s', async () => {
    const gateA = deferred();
    registry.register(
      makeTool('tool_a', async () => {
        await gateA.promise;
        return { success: true, action: 'tool_a', message: 'A done', changes: { who: 'A' } };
      }),
    );
    registry.register(
      makeTool('tool_b', async () => ({
        success: true,
        action: 'tool_b',
        message: 'B done',
        changes: { who: 'B' },
      })),
    );

    const aPromise = registry.execute('tool_a', {});
    const bResult = await registry.execute('tool_b', {}); // B starts and finishes while A is parked

    expect(bResult.action).toBe('tool_b');
    expect(bResult.changes).toEqual({ who: 'B' });

    gateA.resolve();
    const aResult = await aPromise;
    expect(aResult.action).toBe('tool_a');
    expect(aResult.changes).toEqual({ who: 'A' });
  });

  it('nested execute() inherits its OWN top-level provenance across an interleaved sibling', async () => {
    registry.register(
      makeTool('inner_probe', async () => ({
        success: true,
        action: 'inner_probe',
        message: 'probed',
        changes: { seen: getCurrentExecuteContext()?.provenance ?? 'none' },
      })),
    );

    const gateA = deferred();
    const makeOuter = (name: string, gate?: Deferred): ToolDefinition =>
      makeTool(name, async () => {
        const atEntry = getCurrentExecuteContext()?.provenance;
        if (gate) await gate.promise;
        // The nested call happens AFTER the sibling has started (and for
        // outer_a, after the sibling has fully completed) — inheritance must
        // still come from this call's own context.
        const inner = await registry.execute('inner_probe', {});
        return {
          success: true,
          action: name,
          message: 'ok',
          changes: {
            atEntry,
            nestedSaw: (inner.changes as { seen: string }).seen,
          },
        };
      });
    registry.register(makeOuter('outer_a', gateA));
    registry.register(makeOuter('outer_b'));

    const aPromise = registry.execute('outer_a', {}, { provenance: 'user' });
    await settle(); // outer_a is parked on its gate with its context entered
    const bResult = await registry.execute('outer_b', {}, { provenance: 'agent' });

    gateA.resolve();
    const aResult = await aPromise;

    expect(bResult.changes).toEqual({ atEntry: 'agent', nestedSaw: 'agent' });
    // The regression this guards: outer_a's nested call must see 'user' —
    // not 'agent' (context bleed from B) and not 'system' (context loss).
    expect(aResult.changes).toEqual({ atEntry: 'user', nestedSaw: 'user' });
  });

  it('stamps relayed events with the emitting call\'s provenance under interleaving', async () => {
    const bus = DomainEventBus.getInstance();
    const captured: DomainEvent[] = [];
    const unsubscribe = bus.subscribeAll((e) => captured.push(e));
    try {
      const gateA = deferred();
      registry.register(
        makeTool('emitter_a', async () => {
          await gateA.promise;
          return {
            success: true,
            action: 'emitter_a',
            message: 'ok',
            events: [makeDomainEvent('scene:created', { sceneId: 'from-a', name: 'A' })],
          };
        }),
      );
      registry.register(
        makeTool('emitter_b', async () => ({
          success: true,
          action: 'emitter_b',
          message: 'ok',
          events: [makeDomainEvent('scene:created', { sceneId: 'from-b', name: 'B' })],
        })),
      );

      const aPromise = registry.execute('emitter_a', {}, { provenance: 'user' });
      await registry.execute('emitter_b', {}, { provenance: 'agent' });
      gateA.resolve();
      await aPromise;

      const byScene = new Map(
        captured.map((e) => [(e.payload as { sceneId: string }).sceneId, e.provenance]),
      );
      expect(byScene.get('from-b')).toBe('agent');
      expect(byScene.get('from-a')).toBe('user'); // finished last, must not pick up 'agent'
    } finally {
      unsubscribe();
    }
  });

  it('does not re-prompt a nested irreversible tool while an unrelated approval is pending', async () => {
    const approvalGate = deferred();
    requireToolApproval.mockImplementation(async () => {
      await approvalGate.promise;
      return { approved: true };
    });

    registry.register(
      makeTool(
        'danger_tool',
        async () => ({ success: true, action: 'danger_tool', message: 'did it' }),
        { irreversible: true },
      ),
    );
    registry.register(
      makeTool('composite', async () => {
        const nested = await registry.execute('danger_tool', {});
        return { success: nested.success, action: 'composite', message: 'ran nested' };
      }),
    );

    // Top-level irreversible call: parks in the approval dialog.
    const topLevel = registry.execute('danger_tool', {}, { provenance: 'agent' });
    await settle();
    expect(requireToolApproval).toHaveBeenCalledTimes(1);

    // Composite runs to completion WHILE that approval is pending — its
    // nested danger_tool call inherits the composite's context and must not
    // prompt again.
    const composite = await registry.execute('composite', {}, { provenance: 'user' });
    expect(composite.success).toBe(true);
    expect(requireToolApproval).toHaveBeenCalledTimes(1);

    approvalGate.resolve();
    const topResult = await topLevel;
    expect(topResult.success).toBe(true);
    expect(requireToolApproval).toHaveBeenCalledTimes(1);
  });

  it('same idempotencyKey concurrent executes run the handler exactly once and share the result', async () => {
    const gate = deferred();
    let runs = 0;
    registry.register(
      makeTool('slow_tool', async () => {
        runs++;
        await gate.promise;
        return { success: true, action: 'slow_tool', message: 'ok', changes: { runs } };
      }),
    );

    const first = registry.execute('slow_tool', { idempotencyKey: 'k1' });
    const second = registry.execute('slow_tool', { idempotencyKey: 'k1' });
    await settle();
    expect(runs).toBe(1); // second call joined the in-flight execution

    gate.resolve();
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1).toEqual(r2);
    expect(r1.changes).toEqual({ runs: 1 });

    // A DIFFERENT key executes independently.
    const third = await registry.execute('slow_tool', { idempotencyKey: 'k2' });
    expect(runs).toBe(2);
    expect(third.changes).toEqual({ runs: 2 });
  });
});
