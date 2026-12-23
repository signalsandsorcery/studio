/**
 * @jest-environment node
 *
 * S-390 per-call tagging (mgmt ruling on the S-393 live replay): a UI reaction forwards the triggering event's
 * `{ intentId, actor }` on its IPC payload as `trigger`; the user-intent wrappers run that write inside the triggering
 * intent (its actor, its id) — it is the agent's, not the local owner's. A malformed trigger is ignored (owner intent).
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import type { IpcMainInvokeEvent } from 'electron';
import { IntentLog } from '../intent-log';
import { DomainEventBus } from '../domain-event-bus';
import { EventStream } from '../event-stream';
import { getCurrentExecuteContext } from '../tool-registry';
import { clearActiveUiCommandsForTests } from '../ui-command-context';
import { toolBackedIpcHandler, userEventOptions, userIntentHandler } from '../user-intent';
import { makeDomainEvent, type DomainEvent } from '../../../shared/types/domain-events';
import type { Actor } from '../../../shared/types/actor';

const AGENT: Actor = { participantId: 'local:cli-door', kind: 'agent', surface: 'http', verified: true, runId: 'run_9' };
const ev = { sender: { id: 7 } } as unknown as IpcMainInvokeEvent;
let seen: DomainEvent[];

beforeEach(() => {
  IntentLog.resetForTests();
  EventStream.resetForTests();
  DomainEventBus.getInstance().clear();
  clearActiveUiCommandsForTests();
  seen = [];
  DomainEventBus.getInstance().subscribeAll((e: DomainEvent) => seen.push(e));
});

describe('IPC writes of a UI reaction ride the triggering intent', () => {
  it('a well-formed trigger: the handler runs as the agent in its intent; no owner intent is opened', async () => {
    let inside: ReturnType<typeof getCurrentExecuteContext>;
    const handler = userIntentHandler('deck:setActiveScene', async (_e, _req: unknown) => {
      inside = getCurrentExecuteContext();
      DomainEventBus.getInstance().emit(makeDomainEvent('scene:activated', { sceneId: 's1' }, userEventOptions()));
      return { success: true };
    });
    await handler(ev, { deckId: 'loop-a', contentId: 's1', contentType: 'scene', trigger: { intentId: 'int_agent_1', actor: AGENT } });
    expect(inside?.intentId).toBe('int_agent_1');
    expect(inside?.actor).toEqual(AGENT);
    expect(inside?.provenance).toBe('agent');
    expect(seen[0]).toMatchObject({ intentId: 'int_agent_1', provenance: 'agent', actor: { participantId: 'local:cli-door' } });
    expect(IntentLog.getInstance().query({})).toEqual([]);
  });

  it('tool-backed handlers honour it too', async () => {
    let inside: ReturnType<typeof getCurrentExecuteContext>;
    const handler = toolBackedIpcHandler('track:setMute', async (_e, _req: unknown) => {
      inside = getCurrentExecuteContext();
      return { success: true };
    });
    await handler(ev, { trackId: 't', mute: true, trigger: { intentId: 'int_agent_2', actor: AGENT } });
    expect(inside?.intentId).toBe('int_agent_2');
  });

  it.each([
    ['no trigger', { deckId: 'loop-a' }],
    ['a trigger without an int_ id', { trigger: { intentId: 'nope', actor: AGENT } }],
    ['a trigger with a malformed actor', { trigger: { intentId: 'int_x', actor: { participantId: 'x' } } }],
    ['a non-object payload', 'loop-a'],
  ])('%s → the write is the local owner\'s own intent, as before', async (_label, payload) => {
    let inside: ReturnType<typeof getCurrentExecuteContext>;
    const handler = userIntentHandler('deck:setActiveScene', async (_e, _req: unknown) => {
      inside = getCurrentExecuteContext();
      return { success: true };
    });
    await handler(ev, payload);
    // The owner's own intent (its own store, not an execute context): never the trigger's agent.
    expect(inside?.actor).not.toEqual(AGENT);
    const rows = IntentLog.getInstance().query({});
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool: 'deck:setActiveScene', actor: { participantId: 'local:owner' } });
  });
});
