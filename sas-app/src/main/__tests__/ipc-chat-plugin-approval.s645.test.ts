/**
 * S-645 (D-499 headless): the in-chat approval card has a consumer only while a chat turn is live — the renderer
 * subscribes to `chat-plugin:event` for the duration of its `send-message` invoke and no longer. Outside a turn the
 * card would go to nobody and wait forever (the pre-S-645 hang), so the provider declines and the gate uses the
 * modal; a card pending when the window goes away is withdrawn and the request answers.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

const ipcHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
jest.mock('electron', () => ({
  ipcMain: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handle: jest.fn().mockImplementation((...args: any[]) => {
      ipcHandlers[args[0] as string] = args[1] as (...a: unknown[]) => Promise<unknown>;
    }),
  },
}));

let mockChatPlugin: { chat: MockFn } | null = null;
jest.mock('../services/plugin-registry', () => ({
  PluginRegistry: {
    getInstance: (): { get: (id: string) => unknown } => ({
      get: (id: string): unknown =>
        id === '@signalsandsorcery/chat-panel' && mockChatPlugin ? { plugin: mockChatPlugin } : undefined,
    }),
  },
}));

const mockRequireConsent = jest.fn<(req: unknown) => Promise<{ approved: boolean }>>();
jest.mock('../services/agent-consent', () => ({
  requireConsent: (req: unknown): Promise<{ approved: boolean }> => mockRequireConsent(req),
}));

import { registerChatPluginIpc, cancelPendingClarification, isChatTurnLive } from '../ipc-chat-plugin';
import {
  requireToolApproval,
  setApprovalPresence,
  _resetApprovalGateForTests,
  type ApprovalPresence,
  type ToolApprovalResult,
} from '../services/approval-gate';

const REQ = { toolName: 'project_delete', params: { projectId: 'p1' } };

function makeWindow(): { webContents: { send: MockFn } } {
  return { webContents: { send: jest.fn() as MockFn } };
}

function fakePresence(): ApprovalPresence & { detach(): void } {
  let attached = true;
  const watchers = new Set<() => void>();
  return {
    isAttached: (): boolean => attached,
    watchDetach: (cb: () => void): (() => void) => {
      watchers.add(cb);
      return (): void => void watchers.delete(cb);
    },
    detach(): void {
      attached = false;
      for (const w of [...watchers]) w();
    },
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

/** The ask_user card events the provider pushed to the renderer. */
function cardEvents(win: { webContents: { send: MockFn } }, type: string): Array<Record<string, unknown>> {
  return win.webContents.send.mock.calls
    .map((c) => c[1] as Record<string, unknown>)
    .filter((e) => e.type === type && e.toolName === 'ask_user');
}

describe('S-645 chat approval card needs a live chat turn', () => {
  let win: ReturnType<typeof makeWindow>;
  let presence: ReturnType<typeof fakePresence>;

  beforeEach(() => {
    for (const k of Object.keys(ipcHandlers)) delete ipcHandlers[k];
    _resetApprovalGateForTests();
    cancelPendingClarification('test reset');
    mockRequireConsent.mockReset();
    mockRequireConsent.mockResolvedValue({ approved: false });
    delete process.env.ERRANTRY_AUTO_CONSENT;
    win = makeWindow();
    presence = fakePresence();
    registerChatPluginIpc(() => win as unknown as Electron.BrowserWindow);
    setApprovalPresence(presence);
    mockChatPlugin = null;
  });
  afterEach(() => {
    _resetApprovalGateForTests();
    cancelPendingClarification('test reset');
  });

  it('window attached, NO chat turn: no card is sent into the void; the bounded modal answers', async () => {
    jest.useFakeTimers();
    try {
      let settled: ToolApprovalResult | undefined;
      void requireToolApproval(REQ, 'agent').then((r) => (settled = r));
      await flush(); // microtasks only: nothing may wait on a timer or a card
      expect(isChatTurnLive()).toBe(false);
      expect(cardEvents(win, 'tool_call_start')).toHaveLength(0);
      expect(mockRequireConsent).toHaveBeenCalledTimes(1);
      expect(settled).toEqual({ approved: false, reason: 'User declined approval' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('window attached, chat turn live: the card is shown as before and its answer decides', async () => {
    let approval: Promise<ToolApprovalResult> | undefined;
    let finishTurn: () => void = () => undefined;
    mockChatPlugin = {
      chat: (jest.fn() as MockFn).mockImplementation(async () => {
        approval = requireToolApproval(REQ, 'agent');
        await new Promise<void>((r) => (finishTurn = r));
        return { text: 'ok', events: [], iterations: 1, iterationLimitHit: false };
      }),
    };
    const turn = ipcHandlers['chat-plugin:send-message']({}, 'delete the project');
    await flush();
    expect(isChatTurnLive()).toBe(true);
    const starts = cardEvents(win, 'tool_call_start');
    expect(starts).toHaveLength(1);
    expect((starts[0].toolArgs as { options: string[] }).options).toEqual(['Approve', 'Cancel']);
    await expect(ipcHandlers['chat-plugin:clarification-response']({}, 'Approve')).resolves.toEqual({ success: true });
    await expect(approval).resolves.toEqual({ approved: true, reason: undefined });
    expect(mockRequireConsent).not.toHaveBeenCalled();
    finishTurn();
    await turn;
    expect(isChatTurnLive()).toBe(false);
  });

  it('the chat turn ends with the card unanswered (an HTTP call shown mid-turn): answers required, not a user no', async () => {
    let approval: Promise<ToolApprovalResult> | undefined;
    let finishTurn: () => void = () => undefined;
    mockChatPlugin = {
      chat: (jest.fn() as MockFn).mockImplementation(async () => {
        // The HTTP/MCP caller's approval: NOT awaited by the turn, so the turn can end first.
        approval = requireToolApproval(REQ, 'agent');
        await new Promise<void>((r) => (finishTurn = r));
        return { text: 'done', events: [], iterations: 1, iterationLimitHit: false };
      }),
    };
    const turn = ipcHandlers['chat-plugin:send-message']({}, 'something else');
    await flush();
    expect(cardEvents(win, 'tool_call_start')).toHaveLength(1);
    finishTurn();
    await turn;
    await expect(approval).resolves.toEqual({
      approved: false,
      required: true,
      reason: 'The chat turn ended before the approval was answered',
    });
    expect(cardEvents(win, 'tool_call_done')).toHaveLength(1);
  });

  it('window closed while the card is pending: the request answers APPROVAL_REQUIRED and the card is withdrawn', async () => {
    let approval: Promise<ToolApprovalResult> | undefined;
    let finishTurn: () => void = () => undefined;
    mockChatPlugin = {
      chat: (jest.fn() as MockFn).mockImplementation(async () => {
        approval = requireToolApproval(REQ, 'agent');
        await new Promise<void>((r) => (finishTurn = r));
        return { text: 'ok', events: [], iterations: 1, iterationLimitHit: false };
      }),
    };
    const turn = ipcHandlers['chat-plugin:send-message']({}, 'delete the project');
    await flush();
    expect(cardEvents(win, 'tool_call_start')).toHaveLength(1);

    presence.detach();
    await expect(approval).resolves.toEqual({
      approved: false,
      required: true,
      reason: 'The app window closed before the approval was answered',
    });
    await flush();
    const done = cardEvents(win, 'tool_call_done');
    expect(done).toHaveLength(1);
    expect((done[0].result as { stderr: string }).stderr).toMatch(/window closed/);
    // The slot is free: a late click is a no-op, not a phantom approval.
    await expect(ipcHandlers['chat-plugin:clarification-response']({}, 'Approve')).resolves.toEqual({ success: false });
    finishTurn();
    await turn;
  });
});
