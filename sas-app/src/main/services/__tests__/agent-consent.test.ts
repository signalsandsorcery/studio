/**
 * Tests for `requireConsent()` — the gate every capability tool relies on.
 *
 * Strategy: stub out `electron` via jest module mock; verify dialog
 * invocation shape, headless fallback, env-var auto-approve, and audit
 * log. Concurrency test confirms two concurrent calls serialize.
 */

const mockShowMessageBox = jest.fn<
  Promise<{ response: number }>,
  [unknown, unknown]
>();
const mockBrowserWindow = {
  getAllWindows: jest.fn<unknown[], []>(),
};

jest.mock('electron', () => ({
  dialog: {
    showMessageBox: mockShowMessageBox,
  },
  BrowserWindow: mockBrowserWindow,
}));

import {
  requireConsent,
  getConsentAuditLog,
  _resetConsentAuditLogForTests,
} from '../agent-consent';

function liveWindow(): { isDestroyed: () => boolean; isVisible: () => boolean } {
  return { isDestroyed: () => false, isVisible: () => true };
}

describe('requireConsent', () => {
  beforeEach(() => {
    _resetConsentAuditLogForTests();
    mockShowMessageBox.mockReset();
    mockBrowserWindow.getAllWindows.mockReset();
    delete process.env.ERRANTRY_AUTO_CONSENT;
  });

  describe('happy path', () => {
    it('returns approved=true when the user clicks Allow', async () => {
      mockBrowserWindow.getAllWindows.mockReturnValue([liveWindow()]);
      mockShowMessageBox.mockResolvedValueOnce({ response: 1 });

      const result = await requireConsent({
        action: 'Read directory',
        reason: 'unit test',
        details: { path: '/tmp' },
      });

      expect(result.approved).toBe(true);
      expect(mockShowMessageBox).toHaveBeenCalledTimes(1);
    });

    it('returns approved=false when the user clicks Cancel', async () => {
      mockBrowserWindow.getAllWindows.mockReturnValue([liveWindow()]);
      mockShowMessageBox.mockResolvedValueOnce({ response: 0 });

      const result = await requireConsent({
        action: 'Write file',
        reason: 'unit test',
        details: { path: '/tmp/foo' },
        destructive: true,
      });

      expect(result.approved).toBe(false);
    });
  });

  describe('dialog content', () => {
    it('renders all details into the modal body verbatim', async () => {
      mockBrowserWindow.getAllWindows.mockReturnValue([liveWindow()]);
      mockShowMessageBox.mockResolvedValueOnce({ response: 1 });

      await requireConsent({
        action: 'Run shell command',
        reason: 'the agent wants ffmpeg',
        details: {
          command: 'ffmpeg',
          args: ['-i', 'input.wav', 'output.mp3'],
          timeoutMs: 30000,
        },
      });

      const callArgs = mockShowMessageBox.mock.calls[0]?.[1] as {
        detail: string;
        message: string;
      };
      // The reason and every detail key/value should be in the detail body.
      expect(callArgs.detail).toContain('the agent wants ffmpeg');
      expect(callArgs.detail).toContain('command: ffmpeg');
      // Args array stays as a JSON array — NOT concatenated into a shell string.
      expect(callArgs.detail).toContain('["-i","input.wav","output.mp3"]');
      expect(callArgs.detail).toContain('timeoutMs: 30000');
    });

    it('uses warning type and Cancel default for destructive requests', async () => {
      mockBrowserWindow.getAllWindows.mockReturnValue([liveWindow()]);
      mockShowMessageBox.mockResolvedValueOnce({ response: 0 });

      await requireConsent({
        action: 'Run shell command',
        reason: 'rm -rf',
        details: {},
        destructive: true,
      });

      const opts = mockShowMessageBox.mock.calls[0]?.[1] as {
        type: string;
        defaultId: number;
        cancelId: number;
      };
      expect(opts.type).toBe('warning');
      expect(opts.defaultId).toBe(0); // Cancel
      expect(opts.cancelId).toBe(0);
    });

    it('uses question type and Allow default for non-destructive (read) requests', async () => {
      mockBrowserWindow.getAllWindows.mockReturnValue([liveWindow()]);
      mockShowMessageBox.mockResolvedValueOnce({ response: 1 });

      await requireConsent({
        action: 'Read directory',
        reason: 'list samples',
        details: {},
      });

      const opts = mockShowMessageBox.mock.calls[0]?.[1] as {
        type: string;
        defaultId: number;
      };
      expect(opts.type).toBe('question');
      expect(opts.defaultId).toBe(0); // Cancel/Deny by default for all consent prompts (SAS-012)
    });
  });

  describe('headless / no-window fallback', () => {
    it('returns approved=false when no BrowserWindow exists', async () => {
      mockBrowserWindow.getAllWindows.mockReturnValue([]);

      const result = await requireConsent({
        action: 'Read directory',
        reason: 'unit test',
        details: { path: '/tmp' },
      });

      expect(result.approved).toBe(false);
      expect(mockShowMessageBox).not.toHaveBeenCalled();
    });

    it('returns approved=false when all windows are destroyed', async () => {
      mockBrowserWindow.getAllWindows.mockReturnValue([
        { isDestroyed: () => true },
      ]);

      const result = await requireConsent({
        action: 'Read directory',
        reason: 'unit test',
        details: {},
      });

      expect(result.approved).toBe(false);
      expect(mockShowMessageBox).not.toHaveBeenCalled();
    });
  });

  describe('ERRANTRY_AUTO_CONSENT', () => {
    it('approves without prompting when env var is "1"', async () => {
      process.env.ERRANTRY_AUTO_CONSENT = '1';
      mockBrowserWindow.getAllWindows.mockReturnValue([liveWindow()]);

      const result = await requireConsent({
        action: 'Run shell command',
        reason: 'errantry test',
        details: { command: 'ffmpeg' },
      });

      expect(result.approved).toBe(true);
      expect(mockShowMessageBox).not.toHaveBeenCalled();
    });

    it('does NOT auto-approve when env var is "0" or unset', async () => {
      process.env.ERRANTRY_AUTO_CONSENT = '0';
      mockBrowserWindow.getAllWindows.mockReturnValue([liveWindow()]);
      mockShowMessageBox.mockResolvedValueOnce({ response: 1 });

      await requireConsent({
        action: 'Read directory',
        reason: 'real run',
        details: {},
      });

      expect(mockShowMessageBox).toHaveBeenCalledTimes(1);
    });
  });

  describe('audit log', () => {
    it('records every decision in order', async () => {
      mockBrowserWindow.getAllWindows.mockReturnValue([liveWindow()]);
      mockShowMessageBox
        .mockResolvedValueOnce({ response: 1 })
        .mockResolvedValueOnce({ response: 0 });

      await requireConsent({ action: 'Read directory', reason: 'a', details: { path: '/a' } });
      await requireConsent({ action: 'Write file', reason: 'b', details: { path: '/b' }, destructive: true });

      const log = getConsentAuditLog();
      expect(log).toHaveLength(2);
      expect(log[0]).toMatchObject({ action: 'Read directory', approved: true, destructive: false });
      expect(log[1]).toMatchObject({ action: 'Write file', approved: false, destructive: true });
    });

    it('tags the auto-consent fallback in the log', async () => {
      process.env.ERRANTRY_AUTO_CONSENT = '1';

      await requireConsent({ action: 'Read directory', reason: 'errantry', details: {} });

      const log = getConsentAuditLog();
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({ approved: true, fallbackReason: 'auto_consent_env' });
    });

    it('tags the headless fallback in the log', async () => {
      mockBrowserWindow.getAllWindows.mockReturnValue([]);

      await requireConsent({ action: 'Read directory', reason: 'headless', details: {} });

      const log = getConsentAuditLog();
      expect(log[0]).toMatchObject({ approved: false, fallbackReason: 'headless' });
    });

    it('returns a defensive copy (mutating the returned array does not affect internal state)', async () => {
      process.env.ERRANTRY_AUTO_CONSENT = '1';
      await requireConsent({ action: 'A', reason: '', details: {} });
      const log1 = getConsentAuditLog();
      (log1 as unknown[]).push({ fake: true });

      const log2 = getConsentAuditLog();
      expect(log2).toHaveLength(1);
    });
  });

  describe('concurrent calls serialize (single-slot mutex)', () => {
    it('processes two simultaneous calls one at a time', async () => {
      mockBrowserWindow.getAllWindows.mockReturnValue([liveWindow()]);

      // Resolve the first dialog only after the second call has started.
      let resolveFirst!: (v: { response: number }) => void;
      const firstPromise = new Promise<{ response: number }>((res) => {
        resolveFirst = res;
      });
      mockShowMessageBox
        .mockImplementationOnce(() => firstPromise)
        .mockResolvedValueOnce({ response: 1 });

      const p1 = requireConsent({ action: 'First', reason: '', details: {} });
      const p2 = requireConsent({ action: 'Second', reason: '', details: {} });

      // After microtask queue drains, only the first dialog should be open.
      await Promise.resolve();
      await Promise.resolve();
      expect(mockShowMessageBox).toHaveBeenCalledTimes(1);

      resolveFirst({ response: 1 });

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.approved).toBe(true);
      expect(r2.approved).toBe(true);
      expect(mockShowMessageBox).toHaveBeenCalledTimes(2);

      // Audit log preserves call order.
      const log = getConsentAuditLog();
      expect(log.map((e) => e.action)).toEqual(['First', 'Second']);
    });
  });
});

/** S-645: the approval gate aborts a consent request when the app window goes away mid-prompt. */
describe('requireConsent abort signal (S-645)', () => {
  beforeEach(() => {
    _resetConsentAuditLogForTests();
    mockShowMessageBox.mockReset();
    mockBrowserWindow.getAllWindows.mockReset();
    delete process.env.ERRANTRY_AUTO_CONSENT;
  });

  it('an already-aborted request shows no dialog and is denied', async () => {
    mockBrowserWindow.getAllWindows.mockReturnValue([liveWindow()]);
    const abort = new AbortController();
    abort.abort();
    const result = await requireConsent({ action: 'Approve', reason: 'r', details: {}, signal: abort.signal });
    expect(result.approved).toBe(false);
    expect(mockShowMessageBox).not.toHaveBeenCalled();
  });

  it('hands the signal to the dialog so Electron can close it', async () => {
    mockBrowserWindow.getAllWindows.mockReturnValue([liveWindow()]);
    mockShowMessageBox.mockResolvedValueOnce({ response: 0 });
    const abort = new AbortController();
    await requireConsent({ action: 'Approve', reason: 'r', details: {}, destructive: true, signal: abort.signal });
    const opts = mockShowMessageBox.mock.calls[0][1] as { signal?: AbortSignal };
    expect(opts.signal).toBe(abort.signal);
  });
});
