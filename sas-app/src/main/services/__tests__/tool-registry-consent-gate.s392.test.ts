/**
 * @jest-environment node
 *
 * S-392: consent classes enforced at the ToolRegistry.execute() gate, through the REAL requireConsent (Electron's
 * dialog mocked). Without env or grants every classed call still shows today's modal (same arguments, 120 s,
 * headless = denied, ERRANTRY_AUTO_CONSENT=1 approves); SAS_HEADLESS_CONSENT allows / denies per class; run and
 * session grants skip the modal for their participant only; every consumed decision is an intent. The two migrated
 * sites (shell_exec, fs_write_file) are driven for real.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockShowMessageBox = jest.fn<(win: unknown, opts: Record<string, unknown>) => Promise<{ response: number }>>();
const mockGetAllWindows = jest.fn<() => unknown[]>();
jest.mock('electron', () => ({
  dialog: { showMessageBox: (w: unknown, o: Record<string, unknown>) => mockShowMessageBox(w, o) },
  BrowserWindow: { getAllWindows: () => mockGetAllWindows() },
  app: { isHidden: () => false },
}));

import { ToolRegistry } from '../tool-registry';
import { IntentLog, MemoryIntentStore, type IntentRecord } from '../intent-log';
import { EventStream } from '../event-stream';
import { ConsentLedger } from '../consent-ledger';
import { requireConsent, getConsentAuditLog, _resetConsentAuditLogForTests } from '../agent-consent';
import { shell_exec } from '../../tools/shell-tools';
import { fs_write_file, fs_read_file } from '../../tools/fs-tools';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';
import { LOCAL_OWNER_ACTOR, SYSTEM_ACTOR, type Actor } from '../../../shared/types/actor';

const AGENT: Actor = { participantId: 'door:abc', kind: 'agent', surface: 'cli', verified: true, runId: 'run_1' };
const OTHER: Actor = { participantId: 'door:zzz', kind: 'agent', surface: 'cli', verified: true };

let handlerRuns = 0;
const webTool: ToolDefinition = {
  name: 'fetch_thing',
  description: 'test tool in the web class',
  inputSchema: { type: 'object', properties: {}, required: [] },
  consentClass: 'web',
  async handler(): Promise<OperationResult> {
    handlerRuns += 1;
    const { approved } = await requireConsent({ consentClass: 'web', action: 'Fetch a page', reason: 'test', details: { url: 'https://x' } });
    return approved
      ? { success: true, action: 'fetch_thing', message: 'ok' }
      : { success: false, action: 'fetch_thing', message: 'denied', error: 'consent_denied' };
  },
};

function liveWindow(): { isDestroyed: () => boolean; isVisible: () => boolean } {
  return { isDestroyed: () => false, isVisible: () => true };
}
function intents(): IntentRecord[] {
  return IntentLog.getInstance().query({});
}
function decisions(): IntentRecord[] {
  return intents().filter((r: IntentRecord) => r.tool === 'consent_decision');
}

describe('consent classes at the registry gate (S-392)', () => {
  let registry: ToolRegistry;
  let tmp: string;

  beforeEach(() => {
    registry = ToolRegistry.getInstance();
    registry.clear();
    registry.register(webTool);
    registry.register(shell_exec);
    registry.register(fs_write_file);
    registry.register(fs_read_file);
    IntentLog.resetForTests(new MemoryIntentStore());
    EventStream.resetForTests({ streamId: 'gate' });
    ConsentLedger.resetForTests();
    _resetConsentAuditLogForTests();
    mockShowMessageBox.mockReset();
    mockGetAllWindows.mockReset();
    delete process.env.ERRANTRY_AUTO_CONSENT;
    delete process.env.SAS_HEADLESS_CONSENT;
    handlerRuns = 0;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-consent-gate-'));
  });
  afterEach(() => {
    delete process.env.ERRANTRY_AUTO_CONSENT;
    delete process.env.SAS_HEADLESS_CONSENT;
    registry.clear();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe('no env, no grants: today\'s modal, unchanged', () => {
    it('Allow → approved; the decision is an intent decided by the local owner', async () => {
      mockGetAllWindows.mockReturnValue([liveWindow()]);
      mockShowMessageBox.mockResolvedValueOnce({ response: 1 });
      const r = await registry.execute('fetch_thing', {}, { actor: AGENT });
      expect(r.success).toBe(true);
      expect(mockShowMessageBox).toHaveBeenCalledTimes(1);
      const [d] = decisions();
      expect(d).toMatchObject({
        actor: LOCAL_OWNER_ACTOR,
        params: { consentClass: 'web', decision: 'granted', resolution: 'prompt', forTool: 'fetch_thing', participantId: 'door:abc', runId: 'run_1' },
      });
      const toolIntent = intents().find((i: IntentRecord) => i.tool === 'fetch_thing');
      expect(d.params).toMatchObject({ forIntentId: toolIntent?.intentId });
    });

    it('headless → denied without a dialog, decided by the system', async () => {
      mockGetAllWindows.mockReturnValue([]);
      const r = await registry.execute('fetch_thing', {}, { actor: AGENT });
      expect(r).toMatchObject({ success: false, error: 'consent_denied' });
      expect(mockShowMessageBox).not.toHaveBeenCalled();
      expect(decisions()[0]).toMatchObject({ actor: SYSTEM_ACTOR, params: { decision: 'denied', resolution: 'headless' } });
      expect(getConsentAuditLog()[0]).toMatchObject({ approved: false, fallbackReason: 'headless', consentClass: 'web' });
    });

    it('a window nobody can see is not asked in: refused at once, and it does not say that a person declined', async () => {
      mockGetAllWindows.mockReturnValue([{ isDestroyed: () => false, isVisible: () => false, isMinimized: () => false }]);
      const r = await registry.execute('fetch_thing', {}, { actor: AGENT });
      expect(mockShowMessageBox).not.toHaveBeenCalled();
      expect(r).toMatchObject({ success: false, error: 'consent_denied', message: "'fetch_thing' needs approval, but no one could be asked (Studio has no window open). Nothing was run.",
        remediation: { reason: 'Studio has no window open to ask in.' } });
      mockGetAllWindows.mockReturnValue([liveWindow()]);
      mockShowMessageBox.mockResolvedValueOnce({ response: 0 });
      expect(await registry.execute('fetch_thing', {}, { actor: AGENT })).toMatchObject({ error: 'consent_denied', message: 'denied' });
    });

    it('ERRANTRY_AUTO_CONSENT=1 still approves without a dialog', async () => {
      process.env.ERRANTRY_AUTO_CONSENT = '1';
      const r = await registry.execute('fetch_thing', {}, { actor: AGENT });
      expect(r.success).toBe(true);
      expect(mockShowMessageBox).not.toHaveBeenCalled();
      expect(decisions()[0].params).toMatchObject({ decision: 'granted', resolution: 'auto_consent_env' });
      expect(getConsentAuditLog()[0]).toMatchObject({ approved: true, fallbackReason: 'auto_consent_env' });
    });
  });

  describe('SAS_HEADLESS_CONSENT', () => {
    it('allow:<class> approves without a dialog, even with a window', async () => {
      process.env.SAS_HEADLESS_CONSENT = 'allow:web;deny:install';
      mockGetAllWindows.mockReturnValue([liveWindow()]);
      const r = await registry.execute('fetch_thing', {}, { actor: AGENT });
      expect(r.success).toBe(true);
      expect(mockShowMessageBox).not.toHaveBeenCalled();
      expect(decisions()[0]).toMatchObject({ actor: SYSTEM_ACTOR, params: { decision: 'granted', resolution: 'headless-env-allow' } });
      expect(getConsentAuditLog()[0]).toMatchObject({ approved: true, fallbackReason: 'grant' });
    });

    it('deny:<class> refuses at the gate: the handler never runs, the refusal and the decision are intents', async () => {
      process.env.SAS_HEADLESS_CONSENT = 'deny:web';
      process.env.ERRANTRY_AUTO_CONSENT = '1'; // an explicit env deny beats auto-consent
      const r = await registry.execute('fetch_thing', {}, { actor: AGENT });
      expect(r).toMatchObject({ success: false, error: 'consent_denied', remediation: { category: 'consent_denied', retryable: false } });
      expect(handlerRuns).toBe(0);
      expect(mockShowMessageBox).not.toHaveBeenCalled();
      expect(intents().map((i: IntentRecord) => [i.tool, i.status])).toEqual([
        ['consent_decision', 'applied'],
        ['fetch_thing', 'refused'],
      ]);
      expect(decisions()[0].params).toMatchObject({ decision: 'denied', resolution: 'headless-env-deny', participantId: 'door:abc' });
    });

    it('a class the env does not name still prompts', async () => {
      process.env.SAS_HEADLESS_CONSENT = 'allow:shell';
      mockGetAllWindows.mockReturnValue([liveWindow()]);
      mockShowMessageBox.mockResolvedValueOnce({ response: 0 });
      const r = await registry.execute('fetch_thing', {}, { actor: AGENT });
      expect(r.success).toBe(false);
      expect(mockShowMessageBox).toHaveBeenCalledTimes(1);
    });
  });

  describe('grants', () => {
    it('a session grant skips the modal for its participant only', async () => {
      ConsentLedger.getInstance().grant({ participantId: AGENT.participantId, consentClass: 'web', scope: 'session', grantedBy: LOCAL_OWNER_ACTOR });
      mockGetAllWindows.mockReturnValue([liveWindow()]);
      mockShowMessageBox.mockResolvedValue({ response: 0 });
      expect((await registry.execute('fetch_thing', {}, { actor: AGENT })).success).toBe(true);
      expect(mockShowMessageBox).not.toHaveBeenCalled();
      expect((await registry.execute('fetch_thing', {}, { actor: OTHER })).success).toBe(false);
      expect(mockShowMessageBox).toHaveBeenCalledTimes(1);
      expect(decisions().map((d: IntentRecord) => (d.params as { resolution: string }).resolution)).toEqual(['session-grant', 'prompt']);
    });

    it('a run grant covers the actor while its run id matches', async () => {
      ConsentLedger.getInstance().grant({ participantId: AGENT.participantId, consentClass: 'web', scope: 'run', runId: 'run_1', grantedBy: LOCAL_OWNER_ACTOR });
      mockGetAllWindows.mockReturnValue([]);
      expect((await registry.execute('fetch_thing', {}, { actor: AGENT })).success).toBe(true);
      expect((await registry.execute('fetch_thing', {}, { actor: { ...AGENT, runId: 'run_2' } })).success).toBe(false);
    });
  });

  it('a targeted request (S-395 web origins) is decided for its target: an untargeted grant does not cover it', async () => {
    const targeted: ToolDefinition = {
      ...webTool,
      name: 'fetch_origin',
      async handler(params: Record<string, unknown>): Promise<OperationResult> {
        const { approved } = await requireConsent({
          consentClass: 'web', target: String(params.origin), action: 'Fetch a page', reason: 'test', details: {},
        });
        return { success: approved, action: 'fetch_origin', message: approved ? 'ok' : 'denied' };
      },
    };
    registry.register(targeted);
    const ledger = ConsentLedger.getInstance();
    ledger.grant({ participantId: AGENT.participantId, consentClass: 'web', scope: 'session', grantedBy: LOCAL_OWNER_ACTOR });
    ledger.grant({ participantId: AGENT.participantId, consentClass: 'web', target: 'https://a.example', scope: 'session', grantedBy: LOCAL_OWNER_ACTOR });
    mockGetAllWindows.mockReturnValue([]);
    expect((await registry.execute('fetch_origin', { origin: 'https://a.example' }, { actor: AGENT })).success).toBe(true);
    expect((await registry.execute('fetch_origin', { origin: 'https://b.example' }, { actor: AGENT })).success).toBe(false);
    expect(decisions().map((d: IntentRecord) => d.params)).toEqual([
      expect.objectContaining({ decision: 'granted', resolution: 'session-grant', target: 'https://a.example' }),
      expect.objectContaining({ decision: 'denied', resolution: 'headless', target: 'https://b.example' }),
    ]);
  });

  describe('migrated site: shell_exec (class shell)', () => {
    it('prompts exactly as before', async () => {
      mockGetAllWindows.mockReturnValue([liveWindow()]);
      mockShowMessageBox.mockResolvedValueOnce({ response: 0 });
      const r = await registry.execute('shell_exec', { command: 'node', args: ['-e', '1'] }, { actor: AGENT });
      expect(r).toMatchObject({ success: false, error: 'consent_denied' });
      expect(mockShowMessageBox).toHaveBeenCalledTimes(1);
      const opts = mockShowMessageBox.mock.calls[0][1];
      expect(opts).toMatchObject({
        type: 'warning',
        buttons: ['Cancel', 'Allow'],
        defaultId: 0,
        cancelId: 0,
        title: 'Run shell command',
        message: 'Run shell command',
        noLink: true,
      });
      expect(String(opts.detail)).toContain('The chat-plugin agent wants to run an external command on your machine.');
      expect(String(opts.detail)).toContain('command: node');
      expect(String(opts.detail)).toContain('args: ["-e","1"]');
      expect(decisions()[0].params).toMatchObject({ consentClass: 'shell', decision: 'denied', resolution: 'prompt' });
    });

    it('deny:shell refuses before anything spawns; allow:shell runs it with no dialog', async () => {
      const marker = path.join(tmp, 'ran.txt');
      const script = `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`;
      process.env.SAS_HEADLESS_CONSENT = 'deny:shell';
      const refused = await registry.execute('shell_exec', { command: 'node', args: ['-e', script] }, { actor: AGENT });
      expect(refused).toMatchObject({ success: false, error: 'consent_denied' });
      expect(fs.existsSync(marker)).toBe(false);
      process.env.SAS_HEADLESS_CONSENT = 'allow:shell';
      const ran = await registry.execute('shell_exec', { command: 'node', args: ['-e', script] }, { actor: AGENT });
      expect(ran.success).toBe(true);
      expect(fs.existsSync(marker)).toBe(true);
      expect(mockShowMessageBox).not.toHaveBeenCalled();
    });
  });

  describe('migrated site: fs_write_file (class destructive)', () => {
    it('prompts exactly as before and writes on Allow', async () => {
      const target = path.join(tmp, 'new.txt');
      mockGetAllWindows.mockReturnValue([liveWindow()]);
      mockShowMessageBox.mockResolvedValueOnce({ response: 1 });
      const r = await registry.execute('fs_write_file', { path: target, content: 'hi' }, { actor: AGENT });
      expect(r.success).toBe(true);
      const opts = mockShowMessageBox.mock.calls[0][1];
      expect(opts).toMatchObject({ type: 'warning', title: 'Write new file', defaultId: 0, cancelId: 0 });
      expect(String(opts.detail)).toContain('The chat-plugin agent wants to create a new file on your machine.');
      expect(fs.readFileSync(target, 'utf8')).toBe('hi');
      expect(decisions()[0].params).toMatchObject({ consentClass: 'destructive', decision: 'granted' });
    });

    it('deny:destructive refuses at the gate; nothing is written', async () => {
      process.env.SAS_HEADLESS_CONSENT = 'deny:destructive';
      const target = path.join(tmp, 'never.txt');
      const r = await registry.execute('fs_write_file', { path: target, content: 'hi' }, { actor: AGENT });
      expect(r).toMatchObject({ success: false, error: 'consent_denied' });
      expect(fs.existsSync(target)).toBe(false);
    });
  });

  it('fs_read_file is read_local (mgmt ruling, nine classes): other classes\' env allows do not cover it — it prompts as before, and the decision is recorded', async () => {
    const file = path.join(tmp, 'r.txt');
    fs.writeFileSync(file, 'data');
    process.env.SAS_HEADLESS_CONSENT = 'allow:shell,web,destructive';
    mockGetAllWindows.mockReturnValue([liveWindow()]);
    mockShowMessageBox.mockResolvedValueOnce({ response: 1 });
    const r = await registry.execute('fs_read_file', { path: file }, { actor: AGENT });
    expect(r.success).toBe(true);
    expect(mockShowMessageBox).toHaveBeenCalledTimes(1);
    expect(decisions()).toHaveLength(1);
    expect(decisions()[0]).toMatchObject({
      tool: 'consent_decision',
      params: { consentClass: 'read_local', decision: 'granted', resolution: 'prompt', forTool: 'fs_read_file' },
    });
  });

  it('requireConsent called outside the registry with a class honours an env deny (no dialog)', async () => {
    process.env.SAS_HEADLESS_CONSENT = 'deny:screen';
    mockGetAllWindows.mockReturnValue([liveWindow()]);
    const r = await requireConsent({ consentClass: 'screen', action: 'Screenshot', reason: 'r', details: {} });
    expect(r.approved).toBe(false);
    expect(mockShowMessageBox).not.toHaveBeenCalled();
    expect(getConsentAuditLog()[0]).toMatchObject({ approved: false, fallbackReason: 'policy' });
    expect(decisions()[0]).toMatchObject({ actor: SYSTEM_ACTOR, params: { decision: 'denied', resolution: 'headless-env-deny', participantId: 'system' } });
  });
});
