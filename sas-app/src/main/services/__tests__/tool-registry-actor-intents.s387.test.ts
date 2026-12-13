/**
 * S-387 at the ToolRegistry.execute() chokepoint: the structured Actor, the intent id, events stamped with
 * seq/intentId/actor, and the intent log's one append point. Compat: a caller that passes only a provenance sees
 * exactly today's provenance on its events.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { ToolRegistry, getCurrentExecuteContext } from '../tool-registry';
import { IntentLog, MemoryIntentStore } from '../intent-log';
import { EventStream } from '../event-stream';
import { DomainEventBus } from '../domain-event-bus';
import type { ToolDefinition, OperationResult } from '../../../shared/types/tool-registry.types';
import { makeDomainEvent, type DomainEvent } from '../../../shared/types/domain-events';
import { LOCAL_OWNER_ACTOR, SYSTEM_ACTOR, type Actor } from '../../../shared/types/actor';

jest.mock('../approval-gate', () => ({
  requireToolApproval: jest.fn(async () => ({ approved: false, reason: 'User declined approval' })),
}));

const DOOR: Actor = { participantId: 'local:cli-door', kind: 'agent', surface: 'http', verified: true };

function emitting(name: string, extra: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object' as const, properties: {}, required: [] },
    emits: ['scene:activated'],
    handler: async (params: Record<string, unknown>): Promise<OperationResult> => ({
      success: true,
      action: name,
      message: 'ok',
      events: [makeDomainEvent('scene:activated', { sceneId: String(params.sceneId ?? 's1') })],
    }),
    ...extra,
  };
}

describe('Actor + intents at the chokepoint (S-387)', () => {
  let registry: ToolRegistry;
  let bus: DomainEvent[];
  let unsub: () => void;

  beforeEach(() => {
    registry = ToolRegistry.getInstance();
    registry.clear();
    IntentLog.resetForTests(new MemoryIntentStore());
    EventStream.resetForTests({ streamId: 'reg' });
    bus = [];
    unsub = DomainEventBus.getInstance().subscribeAll((e) => bus.push(e));
  });
  afterEach(() => unsub());

  it('provenance-only callers (pre-S-387) keep their provenance; the actor is derived from it', async () => {
    registry.register(emitting('activate'));
    const r = await registry.execute('activate', {}, { provenance: 'user' });
    expect(r.events?.[0]).toMatchObject({ provenance: 'user', actor: LOCAL_OWNER_ACTOR });
    expect(bus[0]).toMatchObject({ provenance: 'user', actor: LOCAL_OWNER_ACTOR, seq: 1 });
  });

  it('no options → system provenance and the system actor, as before', async () => {
    registry.register(emitting('activate'));
    const r = await registry.execute('activate', {});
    expect(r.events?.[0]).toMatchObject({ provenance: 'system', actor: SYSTEM_ACTOR });
  });

  it('an actor-only caller gets legacyProvenance(actor); events carry the actor and the intent id', async () => {
    registry.register(emitting('activate'));
    let announced: string | undefined;
    const r = await registry.execute('activate', {}, { actor: DOOR, onIntent: (id) => (announced = id) });
    expect(announced).toMatch(/^int_/);
    expect(r.events?.[0]).toMatchObject({ provenance: 'agent', actor: DOOR, intentId: announced });
    const [row] = IntentLog.getInstance().query({});
    expect(row).toMatchObject({ intentId: announced, tool: 'activate', status: 'applied', eventTypes: ['scene:activated'], actor: DOOR });
  });

  it('nested calls share the top-level intent and actor; only the top-level call is logged', async () => {
    registry.register(emitting('inner'));
    let innerCtx: ReturnType<typeof getCurrentExecuteContext>;
    registry.register({
      ...emitting('outer'),
      handler: async (): Promise<OperationResult> => {
        const inner = await registry.execute('inner', { sceneId: 's2' });
        innerCtx = getCurrentExecuteContext();
        return { success: true, action: 'outer', message: 'ok', events: inner.events };
      },
    });
    let outerId: string | undefined;
    await registry.execute('outer', {}, { actor: DOOR, onIntent: (id) => (outerId = id) });
    expect(innerCtx?.intentId).toBe(outerId);
    expect(innerCtx?.actor).toBe(DOOR);
    expect(bus.every((e) => e.intentId === outerId && e.actor === DOOR)).toBe(true);
    expect(IntentLog.getInstance().query({}).map((r) => r.tool)).toEqual(['outer']);
  });

  it('read-only tools open no intent and are not logged', async () => {
    registry.register({ ...emitting('peek'), emits: undefined, readOnly: true, handler: async () => ({ success: true, action: 'peek', message: 'ok' }) });
    const onIntent = jest.fn();
    await registry.execute('peek', {}, { actor: DOOR, onIntent });
    expect(onIntent).not.toHaveBeenCalled();
    expect(IntentLog.getInstance().query({})).toEqual([]);
  });

  it('a failed call is logged failed with its error', async () => {
    registry.register({ ...emitting('boom'), emits: undefined, handler: async () => ({ success: false, action: 'boom', message: 'nope', error: 'TRACK_NOT_FOUND' }) });
    await registry.execute('boom', {}, { provenance: 'agent' });
    expect(IntentLog.getInstance().query({})[0]).toMatchObject({ status: 'failed', error: 'TRACK_NOT_FOUND' });
  });

  it('a declined approval is logged refused and the handler never runs', async () => {
    const handler = jest.fn(async (): Promise<OperationResult> => ({ success: true, action: 'rm', message: 'ok' }));
    registry.register({ ...emitting('rm'), emits: undefined, irreversible: true, handler });
    const r = await registry.execute('rm', {}, { actor: DOOR });
    expect(r.success).toBe(false);
    expect(handler).not.toHaveBeenCalled();
    expect(IntentLog.getInstance().query({})[0]).toMatchObject({ tool: 'rm', status: 'refused', error: 'User declined approval' });
  });

  it('a strict event-contract throw still records the intent as failed', async () => {
    registry.register({ ...emitting('silent'), handler: async () => ({ success: true, action: 'silent', message: 'ok' }) });
    await expect(registry.execute('silent', {}, { provenance: 'agent' })).rejects.toThrow(/Event-contract violation/);
    expect(IntentLog.getInstance().query({})[0]).toMatchObject({ tool: 'silent', status: 'failed' });
  });

  it('an idempotent replay is not a second intent', async () => {
    registry.register(emitting('activate'));
    await registry.execute('activate', { idempotencyKey: 'k1' }, { provenance: 'agent' });
    await registry.execute('activate', { idempotencyKey: 'k1' }, { provenance: 'agent' });
    expect(IntentLog.getInstance().query({})).toHaveLength(1);
  });

  it('every intent gets a distinct id and a growing seq', async () => {
    registry.register(emitting('activate'));
    await registry.execute('activate', {}, { provenance: 'agent' });
    await registry.execute('activate', {}, { provenance: 'agent' });
    const rows = IntentLog.getInstance().query({});
    expect(new Set(rows.map((r) => r.intentId)).size).toBe(2);
    expect(rows[1].seq).toBeGreaterThan(rows[0].seq);
  });
});

describe('manifest fields (S-387)', () => {
  it('listTools carries readOnly / consentClass / asyncJob / category', () => {
    const registry = ToolRegistry.getInstance();
    registry.clear();
    registry.register({ ...emitting('a'), emits: undefined, readOnly: true, category: 'inspect' });
    registry.register({ ...emitting('b'), consentClass: 'shell', asyncJob: true });
    registry.register(emitting('dsl_generate_midi')); // listed in the generated TOOL_ASYNC_JOBS
    const byName = new Map(registry.listTools({ includeDeferred: true }).map((t) => [t.name, t]));
    expect(byName.get('a')).toMatchObject({ readOnly: true, category: 'inspect' });
    expect(byName.get('a')?.asyncJob).toBeUndefined();
    expect(byName.get('b')).toMatchObject({ consentClass: 'shell', asyncJob: true });
    expect(byName.get('b')?.readOnly).toBeUndefined();
    expect(byName.get('dsl_generate_midi')?.asyncJob).toBe(true);
  });
});
