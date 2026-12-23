/**
 * @jest-environment node
 *
 * A user IPC channel that declares its field concepts (IPC_CHANNEL_FIELDS) records them on its intent, like a tool.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import type { IpcMainInvokeEvent } from 'electron';
import { IntentLog } from '../intent-log';
import { DomainEventBus } from '../domain-event-bus';
import { clearActiveUiCommandsForTests } from '../ui-command-context';
import { userIntentHandler } from '../user-intent';
import { IPC_CHANNEL_FIELDS, ipcChannelFieldKeys } from '../command-fields';

const ev = { sender: { id: 3 } } as unknown as IpcMainInvokeEvent;

beforeEach(() => {
  IntentLog.resetForTests();
  DomainEventBus.getInstance().clear();
  clearActiveUiCommandsForTests();
});

describe('IPC channels declare their fields', () => {
  it('deck:setActiveScene records project.activeScene on its intent', async () => {
    await userIntentHandler('deck:setActiveScene', async (_e, _req: unknown) => ({ success: true }))(ev, { deckId: 'loop-a', contentId: 's1', contentType: 'scene' });
    const [rowOut] = IntentLog.getInstance().query({});
    expect(rowOut).toMatchObject({ tool: 'deck:setActiveScene', fieldKeys: { fields: ['project.activeScene'] } });
  });

  it('a channel without declared fields records none', async () => {
    await userIntentHandler('scene:setBars', async (_e, _req: unknown) => ({ success: true }))(ev, {});
    const [rowOut] = IntentLog.getInstance().query({});
    expect(rowOut.fieldKeys).toBeUndefined();
  });

  it('the table is what the helper reads', () => {
    expect(ipcChannelFieldKeys('deck:setActiveScene')).toEqual({ fields: [...IPC_CHANNEL_FIELDS['deck:setActiveScene']], scope: [], keys: [] });
    expect(ipcChannelFieldKeys('nope')).toBeUndefined();
  });
});
