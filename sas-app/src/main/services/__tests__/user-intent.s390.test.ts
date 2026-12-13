/**
 * @jest-environment node
 *
 * S-390 (mgmt's D-185 ruling): every user mutation gets an intentId. The sanctioned wrapper opens one intent per
 * IPC mutation (actor local:owner, tool = the channel), stamps it on the events emitted under it, records the
 * outcome, rides an enclosing intent, never changes a registry call's top-level semantics, and — while the
 * CommandGateway performs an agent's ui.* command for that window — carries that command's intent and actor.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import type { IpcMainInvokeEvent } from 'electron';
import { IntentLog } from '../intent-log';
import { DomainEventBus } from '../domain-event-bus';
import { EventStream } from '../event-stream';
import { ToolRegistry, getCurrentExecuteContext } from '../tool-registry';
import { runInExecuteContext, type ExecuteAsyncContext } from '../execute-context';
import { clearActiveUiCommandsForTests, setActiveUiCommand } from '../ui-command-context';
import {
  pluginHostIntentHandler,
  runUserIntent,
  toolBackedIpcHandler,
  userEventOptions,
  userExecuteOptions,
  userIntentHandler,
  userProvenance,
} from '../user-intent';
import { makeDomainEvent, type DomainEvent } from '../../../shared/types/domain-events';
import { LOCAL_OWNER_ACTOR } from '../../../shared/types/actor';
import type { OperationResult } from '../../../shared/types/tool-registry.types';

const AGENT: ExecuteAsyncContext = {
  provenance: 'agent',
  actor: { participantId: 'door:abc', kind: 'agent', surface: 'http', verified: true },
  intentId: 'int_ui_cmd',
};

function event(id: number): IpcMainInvokeEvent {
  return { sender: { id } } as unknown as IpcMainInvokeEvent;
}

let seen: DomainEvent[];

beforeEach(() => {
  IntentLog.resetForTests();
  EventStream.resetForTests();
  DomainEventBus.getInstance().clear();
  clearActiveUiCommandsForTests();
  seen = [];
  DomainEventBus.getInstance().subscribeAll((e: DomainEvent) => seen.push(e));
});

describe('runUserIntent / userIntentHandler', () => {
  it('opens one intent (local:owner, the channel) and stamps it on the events emitted inside', async () => {
    const handler = userIntentHandler('scene:setBars', async (_e: IpcMainInvokeEvent, sceneId: string, bars: number) => {
      DomainEventBus.getInstance().emit(makeDomainEvent('scene:bars-changed', { sceneId, bars }, userEventOptions()));
      return { success: true };
    });
    expect(await handler(event(1), 's1', 8)).toEqual({ success: true });
    const [intent] = IntentLog.getInstance().query({});
    expect(intent).toMatchObject({ tool: 'scene:setBars', actor: LOCAL_OWNER_ACTOR, status: 'applied', params: ['s1', 8], eventTypes: ['scene:bars-changed'] });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ provenance: 'user', actor: LOCAL_OWNER_ACTOR, intentId: intent.intentId, seq: expect.any(Number) });
  });

  it('records a reported failure and a throw', async () => {
    await userIntentHandler('a:b', async () => ({ success: false, error: 'no scene' }))(event(1));
    await expect(userIntentHandler('a:c', async () => {
      throw new Error('boom');
    })(event(1))).rejects.toThrow('boom');
    expect(IntentLog.getInstance().query({}).map((i) => [i.tool, i.status, i.error])).toEqual([
      ['a:b', 'failed', 'no scene'],
      ['a:c', 'failed', 'boom'],
    ]);
  });

  it('rides an enclosing intent instead of opening another', async () => {
    await runUserIntent('outer', {}, async () => {
      await runUserIntent('inner', {}, async () => {
        DomainEventBus.getInstance().emit(makeDomainEvent('bpm:changed', { bpm: 120 }, userEventOptions()));
      });
    });
    const intents = IntentLog.getInstance().query({});
    expect(intents.map((i) => i.tool)).toEqual(['outer']);
    expect(seen[0].intentId).toBe(intents[0].intentId);
  });

  it('a registry call inside stays top-level: its own intent, unchanged provenance (the user context is invisible to it)', async () => {
    const registry = ToolRegistry.getInstance();
    let ctxSeen: unknown = 'unset';
    registry.register({
      name: 's390_probe_tool',
      description: 'probe',
      inputSchema: { type: 'object', properties: {} },
      handler: async (): Promise<OperationResult> => {
        ctxSeen = getCurrentExecuteContext();
        return { success: true, action: 's390_probe_tool', message: 'ok' };
      },
    });
    try {
      await userIntentHandler('track:setOutputDevice', async () => {
        expect(getCurrentExecuteContext()).toBeUndefined();
        await registry.execute('s390_probe_tool', {}, userExecuteOptions());
        return { success: true };
      })(event(1));
      const intents = IntentLog.getInstance().query({});
      expect(intents.map((i) => i.tool).sort()).toEqual(['s390_probe_tool', 'track:setOutputDevice']);
      expect((ctxSeen as ExecuteAsyncContext).provenance).toBe('user');
      expect((ctxSeen as ExecuteAsyncContext).intentId).toBe(intents.find((i) => i.tool === 's390_probe_tool')?.intentId);
    } finally {
      registry.unregister('s390_probe_tool');
    }
  });

  it('outside any context the helpers give exactly the legacy values', () => {
    expect(userProvenance()).toBe('user');
    expect(userEventOptions()).toEqual({ provenance: 'user', actor: LOCAL_OWNER_ACTOR });
    expect(userExecuteOptions()).toEqual({ provenance: 'user' });
  });

  it('inside a plain tool context (not a ui command) the helpers stay legacy too', () => {
    runInExecuteContext(AGENT, () => {
      expect(userProvenance()).toBe('user');
      expect(userEventOptions()).toEqual({ provenance: 'user', actor: LOCAL_OWNER_ACTOR });
      expect(userExecuteOptions()).toEqual({ provenance: 'user' });
    });
  });
});

describe('IPC provenance passthrough (a ui.* command in flight for that window)', () => {
  it('the wrapped handler rides the command\'s intent and carries its actor; no user intent is opened', async () => {
    const clear = setActiveUiCommand(5, AGENT);
    let viaUiOpts: unknown = null;
    let execOpts: unknown = null;
    await userIntentHandler('scene:setBars', async () => {
      viaUiOpts = userEventOptions();
      execOpts = userExecuteOptions();
      DomainEventBus.getInstance().emit(makeDomainEvent('scene:bars-changed', { sceneId: 's', bars: 4 }, userEventOptions()));
      return { success: true };
    })(event(5));
    clear();
    expect(viaUiOpts).toEqual({ provenance: 'agent', actor: AGENT.actor });
    expect(execOpts).toEqual({});
    expect(IntentLog.getInstance().query({})).toEqual([]);
    expect(seen[0]).toMatchObject({ provenance: 'agent', actor: AGENT.actor, intentId: 'int_ui_cmd' });
  });

  it('another window is not affected', async () => {
    const clear = setActiveUiCommand(5, AGENT);
    await userIntentHandler('scene:setBars', async () => {
      expect(userProvenance()).toBe('user');
      return { success: true };
    })(event(6));
    clear();
    expect(IntentLog.getInstance().query({}).map((i) => i.tool)).toEqual(['scene:setBars']);
  });

  it('toolBackedIpcHandler: passthrough only — never an intent of its own', async () => {
    const plain = await toolBackedIpcHandler('track:setMute', async () => getCurrentExecuteContext())(event(1));
    expect(plain).toBeUndefined();
    const clear = setActiveUiCommand(1, AGENT);
    const via = await toolBackedIpcHandler('track:setMute', async () => getCurrentExecuteContext())(event(1));
    clear();
    expect(via).toEqual({ ...AGENT, viaUi: true });
    expect(IntentLog.getInstance().query({})).toEqual([]);
  });
});

describe('pluginHostIntentHandler', () => {
  it('a mutating host method opens a user intent through the panel surface; a read runs bare', async () => {
    const inner = jest.fn(async () => 'ok');
    const handler = pluginHostIntentHandler((m: string) => m === 'setTrackVolume', inner);
    await handler(event(1), '@sas/drum', 'getTracks', []);
    await handler(event(1), '@sas/drum', 'setTrackVolume', ['t1', 0.5], 'scene-1');
    expect(inner).toHaveBeenCalledTimes(2);
    const intents = IntentLog.getInstance().query({});
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({
      tool: 'pluginHost:@sas/drum.setTrackVolume',
      actor: { participantId: 'local:owner', kind: 'human', surface: 'plugin' },
      params: { pluginId: '@sas/drum', method: 'setTrackVolume', args: ['t1', 0.5] },
      status: 'applied',
    });
  });
});
