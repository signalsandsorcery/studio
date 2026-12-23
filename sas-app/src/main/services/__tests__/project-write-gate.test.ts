/**
 * S-242 (10-04, mgmt's ruling): no project write lands in a half-switched state. While a project open / create /
 * bind is in flight, writes WAIT for it (bounded) and then run against the project it left bound; reads never wait.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import type { IpcMainInvokeEvent } from 'electron';

// S-591C: getProjectScenes throws if asked: assertSceneInCurrentProject no longer reads the legacy binding store.
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: (): { id: string } => ({ id: 'target' }),
  },
}));
import {
  runExclusiveProjectTransition,
  gateProjectWrite,
  waitForProjectTransitionIdle,
  shouldGateToolDuringTransition,
  __resetProjectTransitionGuardForTesting,
} from '../project-transition-guard';
import {
  shouldGateIpcChannel,
  shouldGateHostMethod,
  gateHostMethod,
  assertSceneInCurrentProject,
  installIpcProjectWriteGate,
  PROJECT_WRITING_EXCLUDED_HOST_METHODS,
  NON_PROJECT_EXCLUDED_HOST_METHODS,
  TRANSITION_STARTER_CHANNELS,
  NO_PROJECT_IPC_CHANNELS,
  type IpcHandleRegistrar,
} from '../project-write-gate';
import { CHANNEL_TOOL_MAP } from '../../tools/tool-coverage-ledger';
import { HOST_METHOD_TOOL_MAP, EXCLUDED_HOST_METHODS } from '../../tools/plugin-host-coverage-ledger';
import { ToolRegistry } from '../tool-registry';
import type { ToolDefinition, OperationResult } from '../../../shared/types/tool-registry.types';

/** A transition the test ends by hand. */
function holdTransition(kind: 'open' | 'new' | 'bind' = 'open'): { end: () => void; done: Promise<unknown> } {
  let end: () => void = () => undefined;
  const ended = new Promise<void>((resolve: () => void) => {
    end = resolve;
  });
  const done = runExclusiveProjectTransition(kind, 'test project', async () => {
    await ended;
    return 'switched';
  });
  return { end, done };
}

const tick = (): Promise<void> => new Promise((resolve: () => void) => setTimeout(resolve, 0));

describe('S-242: project writes wait out an in-flight project transition', () => {
  beforeEach(() => {
    __resetProjectTransitionGuardForTesting();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  describe('the gate', () => {
    it('no transition: a write goes ahead at once', async () => {
      expect(await gateProjectWrite('write')).toBeNull();
    });

    it('a write during a transition runs only after the transition has finished', async () => {
      const order: string[] = [];
      const t = holdTransition();
      const write = gateProjectWrite('write').then((r: unknown) => order.push(r === null ? 'write ran' : 'write refused'));
      await tick();
      expect(order).toEqual([]);
      order.push('transition ended');
      t.end();
      await t.done;
      await write;
      expect(order).toEqual(['transition ended', 'write ran']);
    });

    it('a transition that starts as the previous one ends is waited out too (one shared budget)', async () => {
      const order: string[] = [];
      const first = holdTransition('new');
      let second: { end: () => void; done: Promise<unknown> } | null = null;
      // Woken BEFORE the write (registered first): starts the next transition before the write re-checks.
      void waitForProjectTransitionIdle(10_000).then(() => {
        second = holdTransition('bind');
      });
      const write = gateProjectWrite('write').then((r: unknown) => order.push(r === null ? 'write ran' : 'refused'));
      first.end();
      await first.done;
      await tick();
      expect(order).toEqual([]);
      second!.end();
      await second!.done;
      await write;
      expect(order).toEqual(['write ran']);
    });

    it('a transition that outlives the bound: the write is REFUSED with PROJECT_STILL_LOADING', async () => {
      const t = holdTransition();
      const refusal = await gateProjectWrite('write', 30);
      expect(refusal).toMatchObject({ success: false, busy: true, code: 'PROJECT_STILL_LOADING' });
      expect(refusal?.error).toMatch(/still loading/);
      t.end();
      await t.done;
    });
  });

  describe('classification (from the coverage ledgers)', () => {
    it('every host method the ledger EXCLUDES is classified as a project writer or not — exactly once', () => {
      for (const method of Object.keys(EXCLUDED_HOST_METHODS)) {
        const writer = PROJECT_WRITING_EXCLUDED_HOST_METHODS.has(method);
        const other = NON_PROJECT_EXCLUDED_HOST_METHODS.has(method);
        expect({ method, classified: writer !== other }).toEqual({ method, classified: true });
      }
      for (const method of [...PROJECT_WRITING_EXCLUDED_HOST_METHODS, ...NON_PROJECT_EXCLUDED_HOST_METHODS]) {
        expect({ method, inLedger: method in EXCLUDED_HOST_METHODS }).toEqual({ method, inLedger: true });
      }
    });

    it('host methods: the ledger\'s mutating ones and the excluded writers wait; reads do not', () => {
      expect(shouldGateHostMethod('createTrack')).toBe(true);
      expect(shouldGateHostMethod('adoptSceneTracks')).toBe(true);
      expect(shouldGateHostMethod('setSceneData')).toBe(true);
      expect(shouldGateHostMethod('getValidRoles')).toBe(false);
      for (const [method, mapping] of Object.entries(HOST_METHOD_TOOL_MAP)) {
        expect({ method, gated: shouldGateHostMethod(method) }).toEqual({ method, gated: mapping.kind === 'mutating' });
      }
    });

    it('IPC: every mutating channel waits except the ones that START a transition (they refuse with busy instead) and those that touch no project', () => {
      expect([...NO_PROJECT_IPC_CHANNELS].filter((channel) => CHANNEL_TOOL_MAP[channel]?.kind !== 'mutating')).toEqual([]);
      for (const [channel, mapping] of Object.entries(CHANNEL_TOOL_MAP)) {
        const expected = mapping.kind === 'mutating' && !TRANSITION_STARTER_CHANNELS.has(channel) && !NO_PROJECT_IPC_CHANNELS.has(channel);
        expect({ channel, gated: shouldGateIpcChannel(channel) }).toEqual({ channel, gated: expected });
      }
      expect(shouldGateIpcChannel('binding:openProject')).toBe(false);
      expect(shouldGateIpcChannel('project:save')).toBe(true);
      expect(shouldGateIpcChannel('arrangement:getView')).toBe(false);
    });

    it('tools: non-readOnly tools wait, readOnly ones and the transition starters do not', () => {
      expect(shouldGateToolDuringTransition('dsl_track_create', false)).toBe(true);
      expect(shouldGateToolDuringTransition('sas_inspect_project', true)).toBe(false);
      expect(shouldGateToolDuringTransition('project_switch', false)).toBe(false);
      expect(shouldGateToolDuringTransition('project_open', false)).toBe(false);
    });
  });

  describe('the chokepoints', () => {
    it('IPC: a gated channel\'s handler waits for the transition; an ungated one answers at once', async () => {
      const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
      const registrar: IpcHandleRegistrar = {
        handle: (channel, listener) => {
          handlers.set(channel, listener);
        },
      };
      installIpcProjectWriteGate(registrar);
      installIpcProjectWriteGate(registrar); // idempotent
      const order: string[] = [];
      registrar.handle('project:save', async () => {
        order.push('save ran');
        return { success: true };
      });
      registrar.handle('arrangement:getView', async () => {
        order.push('read ran');
        return { ok: true };
      });
      const t = holdTransition();
      const save = handlers.get('project:save')!({} as IpcMainInvokeEvent);
      await handlers.get('arrangement:getView')!({} as IpcMainInvokeEvent);
      expect(order).toEqual(['read ran']);
      t.end();
      await t.done;
      expect(await save).toEqual({ success: true });
      expect(order).toEqual(['read ran', 'save ran']);
    });

    it('plugin host: createTrack waits for the transition; a read passes straight through', async () => {
      const order: string[] = [];
      const t = holdTransition();
      const create = gateHostMethod('synth', 'createTrack').then(() => order.push('createTrack'));
      await gateHostMethod('synth', 'getValidRoles');
      order.push('getValidRoles');
      await tick();
      expect(order).toEqual(['getValidRoles']);
      t.end();
      await t.done;
      await create;
      expect(order).toEqual(['getValidRoles', 'createTrack']);
    });

    it('plugin host: reports whether it WAITED; after a wait, a scene of the closed project is REFUSED (nothing written)', async () => {
      expect(await gateHostMethod('synth', 'createTrack')).toBe(false); // idle: no wait
      const t = holdTransition();
      const waited = gateHostMethod('synth', 'createTrack');
      t.end();
      await t.done;
      expect(await waited).toBe(true);
      // S-591C: with no core project open no legacy project is ever bound (D-672): no scene is the open project's
      await expect(assertSceneInCurrentProject('target-scene', 'synth.createTrack')).rejects.toMatchObject({
        code: 'PROJECT_CHANGED_WHILE_WAITING',
      });
      await expect(assertSceneInCurrentProject('outgoing-scene', 'synth.createTrack')).rejects.toMatchObject({
        code: 'PROJECT_CHANGED_WHILE_WAITING',
      });
    });

    it('ToolRegistry: a write tool waits for the transition and runs AFTER it; a readOnly tool runs at once', async () => {
      let bound = 'outgoing';
      const registry = ToolRegistry.getInstance();
      const seen: string[] = [];
      const def = (name: string, readOnly: boolean): ToolDefinition => ({
        name,
        description: name,
        readOnly,
        inputSchema: { type: 'object' as const, properties: {}, required: [] },
        handler: async (): Promise<OperationResult> => {
          seen.push(`${name}@${bound}`);
          return { success: true, action: name, message: 'ok' };
        },
      });
      registry.register(def('s242_gate_write', false));
      registry.register(def('s242_gate_read', true));
      const t = holdTransition();
      const write = registry.execute('s242_gate_write', {});
      await registry.execute('s242_gate_read', {});
      expect(seen).toEqual(['s242_gate_read@outgoing']);
      bound = 'target'; // the transition binds the target before it ends
      t.end();
      await t.done;
      expect(await write).toMatchObject({ success: true });
      expect(seen).toEqual(['s242_gate_read@outgoing', 's242_gate_write@target']);
    });
  });
});
