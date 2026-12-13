/**
 * Approval gate (Phase 3b) — resolution order + registry enforcement.
 *
 * Gate order: ERRANTRY_AUTO_CONSENT short-circuit → S-645 headless answer
 * (no window attached: EVERY provenance, cli included, APPROVAL_REQUIRED at once; D-501)
 * → interactive provider (agent provenance only) → requireConsent modal
 * fallback, both racing the window's detach. Registry: `irreversible: true`
 * tools gate at TOP-LEVEL execute only; deny → structured `approval_denied`,
 * required → typed `APPROVAL_REQUIRED`; never the handler.
 */

const mockRequireConsent = jest.fn();
jest.mock('../agent-consent', () => ({
  requireConsent: (...args: unknown[]) => mockRequireConsent(...args),
}));

import {
  APPROVAL_REQUIRED_HOW,
  requireToolApproval,
  setApprovalPresence,
  setInteractiveApprovalProvider,
  _resetApprovalGateForTests,
  type ApprovalPresence,
} from '../approval-gate';
import { ToolRegistry } from '../tool-registry';
import type {
  ToolDefinition,
  OperationResult,
} from '../../../shared/types/tool-registry.types';

const REQ = { toolName: 'scene_delete', params: { sceneId: 's1' } };

/** A fake app window: attached until `detach()` (fires every watcher, like 'hide' / 'closed'). */
function fakePresence(initiallyAttached = true): ApprovalPresence & { detach(): void; watchers: number } {
  let attached = initiallyAttached;
  const watchers = new Set<() => void>();
  return {
    isAttached: () => attached,
    watchDetach(onDetach: () => void): () => void {
      watchers.add(onDetach);
      return () => void watchers.delete(onDetach);
    },
    detach(): void {
      attached = false;
      for (const w of [...watchers]) w();
      watchers.clear();
    },
    get watchers(): number {
      return watchers.size;
    },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  _resetApprovalGateForTests();
  delete process.env.ERRANTRY_AUTO_CONSENT;
  mockRequireConsent.mockResolvedValue({ approved: false });
  // The pre-S-645 cases below describe a renderer that is attached.
  setApprovalPresence(fakePresence(true));
});

afterEach(() => {
  _resetApprovalGateForTests();
  delete process.env.ERRANTRY_AUTO_CONSENT;
});

describe('requireToolApproval resolution order', () => {
  it('ERRANTRY_AUTO_CONSENT=1 auto-approves without any transport', async () => {
    process.env.ERRANTRY_AUTO_CONSENT = '1';
    const provider = jest.fn();
    setInteractiveApprovalProvider(provider as never);
    const result = await requireToolApproval(REQ, 'agent');
    expect(result.approved).toBe(true);
    expect(provider).not.toHaveBeenCalled();
    expect(mockRequireConsent).not.toHaveBeenCalled();
  });

  it('agent provenance uses the interactive provider', async () => {
    const provider = jest.fn(async () => ({ approved: true }));
    setInteractiveApprovalProvider(provider);
    const result = await requireToolApproval(REQ, 'agent');
    expect(result.approved).toBe(true);
    expect(provider).toHaveBeenCalledWith(REQ, expect.any(Object)); // S-645: + the detach AbortSignal
    expect(mockRequireConsent).not.toHaveBeenCalled();
  });

  it('provider denial is final (no modal fallback)', async () => {
    setInteractiveApprovalProvider(async () => ({ approved: false, reason: 'User answered: Cancel' }));
    const result = await requireToolApproval(REQ, 'agent');
    expect(result.approved).toBe(false);
    expect(result.reason).toContain('Cancel');
    expect(mockRequireConsent).not.toHaveBeenCalled();
  });

  it('provider returning null falls back to the consent modal', async () => {
    setInteractiveApprovalProvider(async () => null);
    mockRequireConsent.mockResolvedValue({ approved: true });
    const result = await requireToolApproval(REQ, 'agent');
    expect(result.approved).toBe(true);
    expect(mockRequireConsent).toHaveBeenCalled();
  });

  it('a throwing provider fails CLOSED', async () => {
    setInteractiveApprovalProvider(async () => {
      throw new Error('transport gone');
    });
    const result = await requireToolApproval(REQ, 'agent');
    expect(result.approved).toBe(false);
    expect(mockRequireConsent).not.toHaveBeenCalled();
  });

  it.each(['user', 'cli', 'system'] as const)(
    '%s provenance skips the interactive provider and uses the modal (window attached)',
    async (provenance) => {
      const provider = jest.fn(async () => ({ approved: true }));
      setInteractiveApprovalProvider(provider);
      mockRequireConsent.mockResolvedValue({ approved: false });
      const result = await requireToolApproval(REQ, provenance);
      expect(provider).not.toHaveBeenCalled();
      expect(result.approved).toBe(false);
    },
  );

  it('window attached, consent modal denied → denies (approval_denied, not required)', async () => {
    const result = await requireToolApproval(REQ, 'agent'); // no provider
    expect(result.approved).toBe(false);
    expect(result.reason).toBe('User declined approval');
    expect(result.required).toBeUndefined();
  });
});

describe('ToolRegistry irreversible gating', () => {
  let registry: ToolRegistry;

  function makeTool(
    name: string,
    overrides: Partial<ToolDefinition> = {},
  ): { tool: ToolDefinition; handler: jest.Mock } {
    const handler = jest.fn(async (): Promise<OperationResult> => ({
      success: true,
      action: name,
      message: 'ok',
    }));
    return {
      tool: {
        name,
        description: 'test',
        inputSchema: { type: 'object', properties: {} },
        handler,
        ...overrides,
      },
      handler,
    };
  }

  beforeEach(() => {
    registry = ToolRegistry.getInstance();
    registry.clear();
  });

  afterEach(() => {
    registry.clear();
  });

  it('denied approval returns approval_denied and never runs the handler', async () => {
    setInteractiveApprovalProvider(async () => ({ approved: false, reason: 'no' }));
    const { tool, handler } = makeTool('gate_delete', { irreversible: true });
    registry.register(tool);

    const result = await registry.execute('gate_delete', {}, { provenance: 'agent' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('approval_denied');
    expect(result.remediation?.retryable).toBe(false);
    expect(handler).not.toHaveBeenCalled();
  });

  it('approved calls run the handler', async () => {
    setInteractiveApprovalProvider(async () => ({ approved: true }));
    const { tool, handler } = makeTool('gate_delete2', { irreversible: true });
    registry.register(tool);

    const result = await registry.execute('gate_delete2', {}, { provenance: 'agent' });
    expect(result.success).toBe(true);
    expect(handler).toHaveBeenCalled();
  });

  it('non-irreversible tools are never gated', async () => {
    const provider = jest.fn(async () => ({ approved: false }));
    setInteractiveApprovalProvider(provider);
    const { tool } = makeTool('plain_tool');
    registry.register(tool);

    const result = await registry.execute('plain_tool', {}, { provenance: 'agent' });
    expect(result.success).toBe(true);
    expect(provider).not.toHaveBeenCalled();
  });

  it('nested execution inside an approved composite is NOT re-gated', async () => {
    const provider = jest.fn(async () => ({ approved: true }));
    setInteractiveApprovalProvider(provider);

    const { tool: inner, handler: innerHandler } = makeTool('gated_inner', {
      irreversible: true,
    });
    registry.register(inner);
    registry.register({
      name: 'composite_outer',
      description: 'composite',
      inputSchema: { type: 'object', properties: {} },
      irreversible: true,
      handler: async (): Promise<OperationResult> => {
        // Nested call inherits the execute context — must not re-prompt.
        const innerResult = await registry.execute('gated_inner', {});
        return {
          success: innerResult.success,
          action: 'composite_outer',
          message: innerResult.message,
        };
      },
    });

    const result = await registry.execute('composite_outer', {}, { provenance: 'agent' });
    expect(result.success).toBe(true);
    expect(innerHandler).toHaveBeenCalled();
    // ONE approval for the whole composite — not one per sub-tool.
    expect(provider).toHaveBeenCalledTimes(1);
  });
});

/**
 * S-645 (D-499 headless): with no approval consumer attached a request answers AT ONCE (fake timers: nothing may
 * wait on a timer, and no real sleep), and a window that goes away mid-prompt answers the pending request.
 */
describe('S-645 headless approval answers', () => {
  /** Settle a promise under fake timers without advancing them: flush microtasks only. */
  async function settledWithoutTimers<T>(p: Promise<T>): Promise<{ done: boolean; value?: T }> {
    let state: { done: boolean; value?: T } = { done: false };
    void p.then((value) => {
      state = { done: true, value };
    });
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    return state;
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('no window (presence unset): agent answers required at once — no card, no modal', async () => {
    setApprovalPresence(null);
    const provider = jest.fn(() => new Promise<never>(() => undefined)); // the old hang: a card nobody answers
    setInteractiveApprovalProvider(provider);
    mockRequireConsent.mockImplementation(() => new Promise<never>(() => undefined));
    const settled = await settledWithoutTimers(requireToolApproval(REQ, 'agent'));
    expect(settled.done).toBe(true);
    expect(settled.value).toEqual({ approved: false, required: true, reason: 'No app window is attached to ask the user' });
    expect(provider).not.toHaveBeenCalled();
    expect(mockRequireConsent).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('window present but not attached (closed/hidden): answers required at once', async () => {
    setApprovalPresence(fakePresence(false));
    const settled = await settledWithoutTimers(requireToolApproval(REQ, 'agent'));
    expect(settled.value?.required).toBe(true);
    expect(mockRequireConsent).not.toHaveBeenCalled();
  });

  it.each(['system', 'user', 'cli'] as const)('no window: %s provenance answers required (never approved)', async (prov) => {
    setApprovalPresence(null);
    const settled = await settledWithoutTimers(requireToolApproval(REQ, prov));
    expect(settled.value).toMatchObject({ approved: false, required: true });
  });

  it('no window: cli provenance is refused at once, no modal (D-501: no self-declared bypass)', async () => {
    setApprovalPresence(null);
    const settled = await settledWithoutTimers(requireToolApproval(REQ, 'cli'));
    expect(settled.value).toEqual({ approved: false, required: true, reason: 'No app window is attached to ask the user' });
    expect(mockRequireConsent).not.toHaveBeenCalled();
  });

  it('window attached: cli provenance keeps the modal exactly as before (approve → approved)', async () => {
    const provider = jest.fn(async () => ({ approved: false }));
    setInteractiveApprovalProvider(provider);
    mockRequireConsent.mockResolvedValue({ approved: true });
    const result = await requireToolApproval(REQ, 'cli');
    expect(result).toEqual({ approved: true, reason: undefined });
    expect(provider).not.toHaveBeenCalled();
    expect(mockRequireConsent).toHaveBeenCalledTimes(1);
  });

  it('a presence probe that throws counts as headless (fail toward answering)', async () => {
    setApprovalPresence({
      isAttached: () => {
        throw new Error('window gone');
      },
      watchDetach: () => () => undefined,
    });
    const settled = await settledWithoutTimers(requireToolApproval(REQ, 'agent'));
    expect(settled.value?.required).toBe(true);
  });

  it('window attached: the card is shown as before (provider called with the request)', async () => {
    const presence = fakePresence(true);
    setApprovalPresence(presence);
    const provider = jest.fn(async () => ({ approved: true }));
    setInteractiveApprovalProvider(provider);
    const result = await requireToolApproval(REQ, 'agent');
    expect(result).toEqual({ approved: true });
    expect(provider).toHaveBeenCalledWith(REQ, expect.any(Object));
    expect(presence.watchers).toBe(0); // the detach watcher is released
  });

  it('window closed while the card is pending: answers required and aborts the card', async () => {
    const presence = fakePresence(true);
    setApprovalPresence(presence);
    let seenSignal: AbortSignal | undefined;
    setInteractiveApprovalProvider((_req, signal) => {
      seenSignal = signal;
      return new Promise<never>(() => undefined); // nobody answers the card
    });
    const pending = requireToolApproval(REQ, 'agent');
    expect((await settledWithoutTimers(pending)).done).toBe(false);
    presence.detach();
    const settled = await settledWithoutTimers(pending);
    expect(settled.value).toEqual({
      approved: false,
      required: true,
      reason: 'The app window closed before the approval was answered',
    });
    expect(seenSignal?.aborted).toBe(true);
  });

  it('window closed while the modal is pending: answers required and aborts the modal', async () => {
    const presence = fakePresence(true);
    setApprovalPresence(presence);
    let seenSignal: AbortSignal | undefined;
    mockRequireConsent.mockImplementation((req: { signal?: AbortSignal }) => {
      seenSignal = req.signal;
      return new Promise<never>(() => undefined);
    });
    const pending = requireToolApproval(REQ, 'cli');
    expect((await settledWithoutTimers(pending)).done).toBe(false);
    presence.detach();
    const settled = await settledWithoutTimers(pending);
    expect(settled.value?.required).toBe(true);
    expect(seenSignal?.aborted).toBe(true);
  });

  it('the modal dismissed BY the window closing (resolves before the hide event) answers required, not denied', async () => {
    const presence = fakePresence(true);
    setApprovalPresence(presence);
    // Real Electron: closing the window cancels its sheet; the cancel can arrive before 'hide' fires.
    let attached = true;
    presence.isAttached = (): boolean => attached;
    mockRequireConsent.mockImplementation(async () => {
      attached = false; // the window is gone by the time the dialog's cancel lands
      return { approved: false };
    });
    const settled = await settledWithoutTimers(requireToolApproval(REQ, 'agent'));
    expect(settled.value).toEqual({
      approved: false,
      required: true,
      reason: 'The app window closed before the approval was answered',
    });
  });

  describe('through ToolRegistry.execute (the envelope every adapter returns)', () => {
    let registry: ToolRegistry;
    beforeEach(() => {
      registry = ToolRegistry.getInstance();
      registry.clear();
    });
    afterEach(() => registry.clear());

    function gatedTool(name: string): jest.Mock {
      const handler = jest.fn(async (): Promise<OperationResult> => ({ success: true, action: name, message: 'ran' }));
      registry.register({
        name,
        description: 'test',
        inputSchema: { type: 'object', properties: {} },
        irreversible: true,
        handler,
      });
      return handler;
    }

    it('headless agent call → typed APPROVAL_REQUIRED {tool, how}, at once, handler never runs', async () => {
      setApprovalPresence(null);
      const handler = gatedTool('gate_headless');
      const settled = await settledWithoutTimers(registry.execute('gate_headless', {}, { provenance: 'agent' }));
      expect(settled.done).toBe(true);
      const result = settled.value as OperationResult;
      expect(result.success).toBe(false);
      expect(result.error).toBe('APPROVAL_REQUIRED');
      expect(result.changes).toEqual({ tool: 'gate_headless', how: APPROVAL_REQUIRED_HOW });
      expect(APPROVAL_REQUIRED_HOW).toBe('open the app and approve, or re-run with the app window visible');
      // D-501: agent-facing text never coaches a header that would skip the gate.
      expect(JSON.stringify(result)).not.toMatch(/x-provenance/i);
      expect(result.remediation?.category).toBe('approval_required');
      expect(result.remediation?.retryable).toBe(false);
      expect(handler).not.toHaveBeenCalled();
    });

    it('headless cli call is refused APPROVAL_REQUIRED and the handler never runs (D-501)', async () => {
      setApprovalPresence(null);
      const handler = gatedTool('gate_cli');
      const result = await registry.execute('gate_cli', {}, { provenance: 'cli' });
      expect(result.success).toBe(false);
      expect(result.error).toBe('APPROVAL_REQUIRED');
      expect(result.changes).toEqual({ tool: 'gate_cli', how: APPROVAL_REQUIRED_HOW });
      expect(handler).not.toHaveBeenCalled();
    });

    it('cli call with the window attached and the modal approving runs the handler (unchanged)', async () => {
      mockRequireConsent.mockResolvedValue({ approved: true });
      const handler = gatedTool('gate_cli_attached');
      const result = await registry.execute('gate_cli_attached', {}, { provenance: 'cli' });
      expect(result.success).toBe(true);
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('a user "no" with the window attached stays approval_denied (not APPROVAL_REQUIRED)', async () => {
      setInteractiveApprovalProvider(async () => ({ approved: false, reason: 'User answered: Cancel' }));
      const handler = gatedTool('gate_denied');
      const result = await registry.execute('gate_denied', {}, { provenance: 'agent' });
      expect(result.error).toBe('User answered: Cancel');
      expect(result.remediation?.category).toBe('approval_denied');
      expect(handler).not.toHaveBeenCalled();
    });
  });
});
