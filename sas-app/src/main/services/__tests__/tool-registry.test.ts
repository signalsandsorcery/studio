/**
 * Tests for ToolRegistry
 *
 * Verifies the in-process tool registry singleton:
 * - Singleton pattern
 * - register / has / size / clear
 * - registerAll
 * - execute (happy path, unknown tool, handler exception)
 * - listTools (returns info without handler)
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { ToolRegistry, getCurrentExecuteContext } from '../tool-registry';
import { DomainEventBus } from '../domain-event-bus';
import { makeDomainEvent, type DomainEvent } from '../../../shared/types/domain-events';
import type { ToolDefinition, OperationResult } from '../../../shared/types/tool-registry.types';

// S-387: a relayed event also carries the actor, the intent id and its stream seq.
const relayed = (e: DomainEvent, provenance: string): Record<string, unknown> => ({
  ...e,
  provenance,
  actor: expect.anything(),
  intentId: expect.any(String),
  seq: expect.any(Number),
});

function makeTool(name: string, handler?: (params: Record<string, unknown>) => Promise<OperationResult>): ToolDefinition {
  return {
    name,
    description: `Description for ${name}`,
    inputSchema: { type: 'object' as const, properties: { arg: { type: 'string' } }, required: [] },
    handler: handler ?? jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>().mockResolvedValue({
      success: true,
      action: name,
      message: 'ok',
    }),
  };
}

describe('ToolRegistry', () => {
  let registry: ToolRegistry;

  beforeEach(() => {
    registry = ToolRegistry.getInstance();
    registry.clear();
  });

  // --- Singleton ---

  it('getInstance() returns the same instance', () => {
    const a = ToolRegistry.getInstance();
    const b = ToolRegistry.getInstance();
    expect(a).toBe(b);
  });

  it('a tool that trips over a value it was not given names that value', async () => {
    const tool = makeTool('needs_track', async (params) => ({ success: true, action: 'needs_track', message: (params.track as string).trim() }));
    tool.inputSchema.required = ['track'];
    registry.register(tool);
    expect(await registry.execute('needs_track', {})).toMatchObject({ success: false, message: 'needs_track needs `track`.', error: 'missing_required_input' });
    expect(await registry.execute('needs_track', { track: 'Bass' })).toMatchObject({ success: true, message: 'Bass' });
  });

  // --- register / has ---

  it('register() adds a tool and has() returns true', () => {
    const tool = makeTool('test_tool');
    registry.register(tool);
    expect(registry.has('test_tool')).toBe(true);
    expect(registry.has('nonexistent')).toBe(false);
  });

  it('register() on duplicate name overwrites and logs warning', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const tool1 = makeTool('dup_tool');
    const tool2 = makeTool('dup_tool');
    registry.register(tool1);
    registry.register(tool2);

    expect(registry.has('dup_tool')).toBe(true);
    expect(registry.size).toBe(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Overwriting existing tool: dup_tool'));

    warnSpy.mockRestore();
  });

  // --- registerAll / size ---

  it('registerAll() registers multiple tools and size reflects count', () => {
    const tools = [makeTool('tool_a'), makeTool('tool_b'), makeTool('tool_c')];
    registry.registerAll(tools);
    expect(registry.size).toBe(3);
    expect(registry.has('tool_a')).toBe(true);
    expect(registry.has('tool_b')).toBe(true);
    expect(registry.has('tool_c')).toBe(true);
  });

  // --- execute ---

  it('execute() calls handler with params and returns result', async () => {
    const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>().mockResolvedValue({
      success: true,
      action: 'my_tool',
      message: 'done',
    });
    const tool = makeTool('my_tool', handler);
    registry.register(tool);

    const result = await registry.execute('my_tool', { arg: 'hello' });

    expect(handler).toHaveBeenCalledWith({ arg: 'hello' });
    expect(result.success).toBe(true);
    expect(result.message).toBe('done');
  });

  it('execute() on unknown tool returns { success: false } with error message', async () => {
    const result = await registry.execute('no_such_tool', {});

    expect(result.success).toBe(false);
    expect(result.error).toContain('no_such_tool');
    expect(result.message).toContain('Unknown tool');
  });

  it('execute() catches handler exceptions and returns { success: false }', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>().mockRejectedValue(
      new Error('handler crashed')
    );
    const tool = makeTool('crash_tool', handler);
    registry.register(tool);

    const result = await registry.execute('crash_tool', {});

    expect(result.success).toBe(false);
    expect(result.error).toBe('handler crashed');

    errorSpy.mockRestore();
  });

  // --- listTools ---

  it('listTools() returns name/description/inputSchema without handler', () => {
    const tool = makeTool('list_me');
    registry.register(tool);

    const infos = registry.listTools();

    expect(infos).toHaveLength(1);
    expect(infos[0].name).toBe('list_me');
    expect(infos[0].description).toBe('Description for list_me');
    expect(infos[0].inputSchema).toEqual(tool.inputSchema);
    // Ensure handler is NOT present
    expect((infos[0] as unknown as Record<string, unknown>).handler).toBeUndefined();
  });

  // --- scope filtering (since SDK 1.3.0) ---

  describe('scope filter', () => {
    it('listTools({ scope: "scene" }) returns only scene-tagged tools', () => {
      registry.register({ ...makeTool('scene_one'), scope: 'scene' });
      registry.register({ ...makeTool('scene_two'), scope: 'scene' });
      registry.register({ ...makeTool('project_one'), scope: 'project' });

      const infos = registry.listTools({ scope: 'scene' });
      expect(infos.map((i) => i.name).sort()).toEqual(['scene_one', 'scene_two']);
      expect(infos.every((i) => i.scope === 'scene')).toBe(true);
    });

    it('treats missing scope as project-scoped (opt-in exposure)', () => {
      registry.register(makeTool('untagged'));
      registry.register({ ...makeTool('scoped'), scope: 'scene' });

      const sceneInfos = registry.listTools({ scope: 'scene' });
      expect(sceneInfos.map((i) => i.name)).toEqual(['scoped']);

      const projectInfos = registry.listTools({ scope: 'project' });
      expect(projectInfos.map((i) => i.name)).toEqual(['untagged']);
    });

    it('omitting scope returns every tool regardless of tag', () => {
      registry.register({ ...makeTool('a'), scope: 'scene' });
      registry.register({ ...makeTool('b'), scope: 'project' });
      registry.register(makeTool('c'));

      const infos = registry.listTools();
      expect(infos.map((i) => i.name).sort()).toEqual(['a', 'b', 'c']);
    });

    it('registerAll merges defaults but explicit fields on a tool win', () => {
      const sceneTool = makeTool('x');
      const overrideTool = { ...makeTool('y'), scope: 'project' as const };

      registry.registerAll([sceneTool, overrideTool], { scope: 'scene' });

      expect(registry.get('x')?.scope).toBe('scene');
      expect(registry.get('y')?.scope).toBe('project');
    });
  });

  // --- get() accessor ---

  it('get() returns the full ToolDefinition including scope metadata', () => {
    const tool: ToolDefinition = {
      ...makeTool('lookup_me'),
      scope: 'scene',
      autoBindSceneId: true,
    };
    registry.register(tool);

    const def = registry.get('lookup_me');
    expect(def).toBeDefined();
    expect(def?.scope).toBe('scene');
    expect(def?.autoBindSceneId).toBe(true);
  });

  it('get() returns undefined for an unknown tool', () => {
    expect(registry.get('nope')).toBeUndefined();
  });

  // --- clear ---

  it('clear() removes all tools', () => {
    registry.registerAll([makeTool('a'), makeTool('b')]);
    expect(registry.size).toBe(2);

    registry.clear();

    expect(registry.size).toBe(0);
    expect(registry.has('a')).toBe(false);
  });

  // --- Idempotency (Phase 1c) ---
  //
  // Behavior spec (per Section 8 "Idempotency" in the design doc):
  //   - `idempotencyKey` is a top-level param on execute(), alongside the
  //     tool's own params (which live under a `params` key OR spread at the
  //     top level — both shapes supported for ergonomic parity with the API).
  //   - A tool receives ONLY its own params — idempotencyKey is stripped
  //     before dispatch.
  //   - Cached results are returned transparently on retry; no re-execution.
  //   - Events from the cached call are NOT re-emitted on a cache hit.
  //   - Failed results (success: false) are not cached.

  describe('idempotency', () => {
    let bus: DomainEventBus;
    let received: DomainEvent[];
    let unsubscribe: (() => void) | null;

    beforeEach(() => {
      bus = DomainEventBus.getInstance();
      bus.clear();
      received = [];
      unsubscribe = bus.subscribeAll((event) => received.push(event));
    });

    afterEach(() => {
      unsubscribe?.();
      unsubscribe = null;
      bus.clear();
    });

    it('returns the cached result on retry with the same idempotencyKey', async () => {
      const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>()
        .mockResolvedValue({
          success: true,
          action: 'scene_create',
          message: 'Created scene: Verse',
          changes: { sceneId: 'scene-1', name: 'Verse' },
        });
      registry.register(makeTool('scene_create', handler));

      const first = await registry.execute('scene_create', {
        idempotencyKey: 'retry-1',
        name: 'Verse',
      });
      const second = await registry.execute('scene_create', {
        idempotencyKey: 'retry-1',
        name: 'Verse',
      });

      expect(first.changes?.sceneId).toBe('scene-1');
      expect(second.changes?.sceneId).toBe('scene-1');
      // Handler should have been called exactly once
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('strips idempotencyKey from the params the handler receives', async () => {
      const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>()
        .mockResolvedValue({
          success: true,
          action: 'scene_create',
          message: 'ok',
        });
      registry.register(makeTool('scene_create', handler));

      await registry.execute('scene_create', {
        idempotencyKey: 'retry-2',
        name: 'Verse',
      });

      expect(handler).toHaveBeenCalledWith({ name: 'Verse' });
    });

    it('does NOT re-emit events on a cache hit', async () => {
      const event = makeDomainEvent('scene:created', { sceneId: 'scene-1', name: 'Verse' });
      const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>()
        .mockResolvedValue({
          success: true,
          action: 'scene_create',
          message: 'ok',
          events: [event],
        });
      registry.register(makeTool('scene_create', handler));

      await registry.execute('scene_create', { idempotencyKey: 'retry-3', name: 'Verse' });
      await registry.execute('scene_create', { idempotencyKey: 'retry-3', name: 'Verse' });

      // Events from the cached response should not double-fire
      expect(received.filter((e) => e.type === 'scene:created')).toHaveLength(1);
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('does NOT cache failed results — retry after failure actually re-executes', async () => {
      const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>()
        .mockResolvedValueOnce({
          success: false,
          action: 'scene_create',
          message: 'transient',
          error: 'engine busy',
        })
        .mockResolvedValueOnce({
          success: true,
          action: 'scene_create',
          message: 'ok',
        });
      registry.register(makeTool('scene_create', handler));

      const first = await registry.execute('scene_create', {
        idempotencyKey: 'retry-4',
        name: 'Verse',
      });
      const second = await registry.execute('scene_create', {
        idempotencyKey: 'retry-4',
        name: 'Verse',
      });

      expect(first.success).toBe(false);
      expect(second.success).toBe(true);
      expect(handler).toHaveBeenCalledTimes(2);
    });

    it('concurrent retries with the same key share a single in-flight promise', async () => {
      let resolveHandler: (value: OperationResult) => void = () => {};
      const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>()
        .mockImplementation(() => new Promise<OperationResult>((resolve) => { resolveHandler = resolve; }));
      registry.register(makeTool('slow_tool', handler));

      const p1 = registry.execute('slow_tool', { idempotencyKey: 'k', x: 1 });
      const p2 = registry.execute('slow_tool', { idempotencyKey: 'k', x: 1 });

      resolveHandler({ success: true, action: 'slow_tool', message: 'done' });

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.message).toBe('done');
      expect(r2.message).toBe('done');
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('is transparent when no idempotencyKey is provided (every call executes)', async () => {
      const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>()
        .mockResolvedValue({
          success: true,
          action: 'scene_create',
          message: 'ok',
        });
      registry.register(makeTool('scene_create', handler));

      await registry.execute('scene_create', { name: 'Verse' });
      await registry.execute('scene_create', { name: 'Verse' });

      expect(handler).toHaveBeenCalledTimes(2);
    });

    it('does NOT consider two calls duplicates when idempotencyKey matches but other params differ', async () => {
      const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>()
        .mockResolvedValue({
          success: true,
          action: 'scene_create',
          message: 'ok',
        });
      registry.register(makeTool('scene_create', handler));

      await registry.execute('scene_create', { idempotencyKey: 'shared', name: 'Verse' });
      await registry.execute('scene_create', { idempotencyKey: 'shared', name: 'Chorus' });

      expect(handler).toHaveBeenCalledTimes(2);
    });
  });

  // --- Domain event relay ---

  describe('domain event relay', () => {
    let bus: DomainEventBus;
    let received: DomainEvent[];
    let unsubscribe: (() => void) | null;

    beforeEach(() => {
      bus = DomainEventBus.getInstance();
      bus.clear();
      received = [];
      unsubscribe = bus.subscribeAll((event) => received.push(event));
    });

    afterEach(() => {
      unsubscribe?.();
      unsubscribe = null;
      bus.clear();
    });

    it('relays events from OperationResult to the DomainEventBus', async () => {
      const event = makeDomainEvent('scene:created', { sceneId: 's1', name: 'Verse' });
      const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>().mockResolvedValue({
        success: true,
        action: 'scene_create',
        message: 'ok',
        events: [event],
      });
      registry.register(makeTool('scene_create', handler));

      await registry.execute('scene_create', { name: 'Verse' });

      expect(received).toHaveLength(1);
      // ToolRegistry stamps provenance onto each event before relay; default is 'system'.
      expect(received[0]).toEqual(relayed(event, 'system'));
    });

    it('stamps caller-supplied provenance onto every relayed event', async () => {
      const event = makeDomainEvent('scene:created', { sceneId: 's1', name: 'Verse' });
      const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>().mockResolvedValue({
        success: true,
        action: 'scene_create',
        message: 'ok',
        events: [event],
      });
      registry.register(makeTool('scene_create', handler));

      await registry.execute('scene_create', { name: 'Verse' }, { provenance: 'agent' });

      expect(received).toHaveLength(1);
      expect(received[0].provenance).toBe('agent');
    });

    it('preserves provenance set explicitly by the handler', async () => {
      const event = makeDomainEvent(
        'scene:created',
        { sceneId: 's1', name: 'Verse' },
        { provenance: 'user' }
      );
      const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>().mockResolvedValue({
        success: true,
        action: 'scene_create',
        message: 'ok',
        events: [event],
      });
      registry.register(makeTool('scene_create', handler));

      // Even if execute() declares 'agent', the handler's explicit 'user' wins.
      await registry.execute('scene_create', { name: 'Verse' }, { provenance: 'agent' });

      expect(received[0].provenance).toBe('user');
    });

    it('emits multiple events in order', async () => {
      const events: DomainEvent[] = [
        makeDomainEvent('scene:created', { sceneId: 's1', name: 'Verse' }),
        makeDomainEvent('track:created', {
          sceneId: 's1',
          trackId: 't1',
          displayName: 'Bass',
          kind: 'synth',
        }),
      ];
      const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>().mockResolvedValue({
        success: true,
        action: 'compose',
        message: 'ok',
        events,
      });
      registry.register(makeTool('compose', handler));

      await registry.execute('compose', {});

      expect(received).toEqual(events.map((e) => relayed(e, 'system')));
    });

    it('does not emit when result has no events', async () => {
      const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>().mockResolvedValue({
        success: true,
        action: 'noop',
        message: 'ok',
      });
      registry.register(makeTool('noop', handler));

      await registry.execute('noop', {});

      expect(received).toHaveLength(0);
    });

    it('does not emit when result has empty events array', async () => {
      const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>().mockResolvedValue({
        success: true,
        action: 'noop',
        message: 'ok',
        events: [],
      });
      registry.register(makeTool('noop', handler));

      await registry.execute('noop', {});

      expect(received).toHaveLength(0);
    });

    it('does not emit when handler throws (error path skips event relay)', async () => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>().mockRejectedValue(
        new Error('boom')
      );
      registry.register(makeTool('bad', handler));

      await registry.execute('bad', {});

      expect(received).toHaveLength(0);
      errorSpy.mockRestore();
    });

    it('does not emit when result reports failure (but tool may still return events)', async () => {
      // Even for failed results, if a tool elects to emit events (e.g. partial
      // success), the registry should relay them. This test documents that the
      // current behavior does relay — failure is NOT a filter.
      const event = makeDomainEvent('track:created', {
        sceneId: 's1',
        trackId: 't1',
        displayName: 'Bass',
        kind: 'synth',
      });
      const handler = jest.fn<(params: Record<string, unknown>) => Promise<OperationResult>>().mockResolvedValue({
        success: false,
        action: 'partial',
        message: 'partial failure',
        events: [event],
      });
      registry.register(makeTool('partial', handler));

      await registry.execute('partial', {});

      expect(received).toEqual([relayed(event, 'system')]);
    });
  });

  // --- C-12: AsyncLocalStorage provenance threading -----------------------
  //
  // The registry stamps every emitted DomainEvent with the calling
  // provenance, then runs the handler inside an AsyncLocalStorage context
  // so any nested execute() call inherits that provenance. This block
  // covers the inheritance contract documented in
  // `docs/chat-cli-architecture.md` § C-12.

  describe('provenance threading via AsyncLocalStorage (C-12)', () => {
    let unsubscribe: (() => void) | null = null;
    let received: DomainEvent[];

    beforeEach(() => {
      received = [];
      unsubscribe = DomainEventBus.getInstance().subscribeAll((e) => received.push(e));
    });

    afterEach(() => {
      unsubscribe?.();
      unsubscribe = null;
    });

    it('getCurrentExecuteContext() is undefined outside of execute()', () => {
      expect(getCurrentExecuteContext()).toBeUndefined();
    });

    it('getCurrentExecuteContext() exposes provenance inside a handler', async () => {
      let observed: string | undefined;
      const tool = makeTool('peek', async () => {
        observed = getCurrentExecuteContext()?.provenance;
        return { success: true, action: 'peek', message: 'ok' };
      });
      registry.register(tool);

      await registry.execute('peek', {}, { provenance: 'agent' });
      expect(observed).toBe('agent');

      await registry.execute('peek', {}, { provenance: 'cli' });
      expect(observed).toBe('cli');
    });

    it('nested execute() inherits the outer provenance when called with no options', async () => {
      const inner = makeTool('inner', async () => {
        const event = makeDomainEvent('track:created', {
          sceneId: 's1',
          trackId: 't1',
          displayName: 'inner',
          kind: 'synth',
        });
        return {
          success: true,
          action: 'inner',
          message: 'ok',
          events: [event],
        };
      });

      const outer = makeTool('outer', async () => {
        // Nested call WITHOUT explicit provenance — must inherit from outer.
        await registry.execute('inner', {});
        return { success: true, action: 'outer', message: 'ok' };
      });

      registry.register(inner);
      registry.register(outer);

      await registry.execute('outer', {}, { provenance: 'agent' });

      // The inner tool's emitted event should carry 'agent' (inherited from
      // outer's execute() context), NOT 'system' (the fallback).
      const fromInner = received.find((e) => e.type === 'track:created');
      expect(fromInner).toBeDefined();
      expect(fromInner?.provenance).toBe('agent');
    });

    it('nested execute() with explicit provenance wins over the inherited one', async () => {
      const inner = makeTool('inner', async () => ({
        success: true,
        action: 'inner',
        message: 'ok',
        events: [
          makeDomainEvent('track:created', {
            sceneId: 's1',
            trackId: 't1',
            displayName: 'inner',
            kind: 'synth',
          }),
        ],
      }));
      const outer = makeTool('outer', async () => {
        await registry.execute('inner', {}, { provenance: 'cli' });
        return { success: true, action: 'outer', message: 'ok' };
      });
      registry.register(inner);
      registry.register(outer);

      await registry.execute('outer', {}, { provenance: 'agent' });
      const fromInner = received.find((e) => e.type === 'track:created');
      expect(fromInner?.provenance).toBe('cli'); // explicit wins
    });

    it('top-level execute() with no options falls back to "system"', async () => {
      const tool = makeTool('emit', async () => ({
        success: true,
        action: 'emit',
        message: 'ok',
        events: [
          makeDomainEvent('track:created', {
            sceneId: 's1',
            trackId: 't1',
            displayName: 'x',
            kind: 'synth',
          }),
        ],
      }));
      registry.register(tool);

      await registry.execute('emit', {});
      expect(received[0].provenance).toBe('system');
    });
  });
});
