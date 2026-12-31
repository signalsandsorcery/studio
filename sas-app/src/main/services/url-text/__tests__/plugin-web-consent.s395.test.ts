/**
 * @jest-environment node
 *
 * S-395: PluginWebConsent — may this plugin read from this origin? Precedence (env deny → session deny → persisted
 * allow → env allow / ledger grant → ask), "allow always" persisting across a restart (a new consent + a new store over
 * the same DB), a refusal lasting the session only, keyed per plugin AND origin, concurrent asks sharing one prompt,
 * the prompt's wording and buttons, and — through the REAL requireConsent with electron mocked — no window = denied.
 */
const mockShowMessageBox = jest.fn<Promise<{ response: number }>, [unknown, Record<string, unknown>]>();
const mockGetAllWindows = jest.fn<unknown[], []>();
jest.mock('electron', () => ({
  dialog: { showMessageBox: mockShowMessageBox },
  BrowserWindow: { getAllWindows: mockGetAllWindows },
}));

import { PluginConsentStore } from '../../plugin-consent-store';
import { ConsentLedger } from '../../consent-ledger';
import { IntentLog, MemoryIntentStore } from '../../intent-log';
import { EventStream } from '../../event-stream';
import { _resetConsentAuditLogForTests, requireConsent, type ConsentRequest, type ConsentResult } from '../../agent-consent';
import { PluginWebConsent, pluginParticipant, sanitizePurpose, webConsentPromptText, type WebConsentAsk } from '../plugin-web-consent';

const A = '@signalsandsorcery/synthv-generator';
const B = '@signalsandsorcery/chat-plugin';

function ask(pluginId: string, origin: string, extra: Partial<WebConsentAsk> = {}): WebConsentAsk {
  const url = new URL(`${origin}/doc/page?q=secret`);
  return { pluginId, displayName: 'Synth V', purpose: 'Use this page as the lyric context', origin, hostname: url.hostname, url, insecure: url.protocol === 'http:', ...extra };
}

// The grants' home: the settings store (pluginConsents), an in-memory handle here
let settingsData: Record<string, unknown>;
const settings = { get: (k: string): unknown => settingsData[k], set: (k: string, v: unknown): void => { settingsData[k] = v; } };
let env: NodeJS.ProcessEnv;
let prompts: ConsentRequest[];
let answer: ConsentResult;

function consent(store: PluginConsentStore = new PluginConsentStore(() => settings)): PluginWebConsent {
  return new PluginWebConsent({
    store: (): PluginConsentStore => store,
    env: (): NodeJS.ProcessEnv => env,
    prompt: async (req: ConsentRequest): Promise<ConsentResult> => {
      prompts.push(req);
      return answer;
    },
  });
}

beforeEach(() => {
  settingsData = {};
  env = {};
  prompts = [];
  answer = { approved: false, choice: 'deny', resolution: 'prompt' };
  ConsentLedger.resetForTests();
  IntentLog.resetForTests(new MemoryIntentStore());
  EventStream.resetForTests({ streamId: 'web-consent' });
  _resetConsentAuditLogForTests();
  mockShowMessageBox.mockReset();
  mockGetAllWindows.mockReset();
  delete process.env.ERRANTRY_AUTO_CONSENT;
  delete process.env.SAS_HEADLESS_CONSENT;
});
afterEach(() => {
});

describe('remembered answers', () => {
  it('"allow always" persists across a new consent + store (a restart): no second prompt', async () => {
    answer = { approved: true, choice: 'allow-always', resolution: 'prompt' };
    expect(await consent().decide(ask(A, 'https://example.com'))).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(await consent().decide(ask(A, 'https://example.com'))).toBe(true);
    expect(prompts).toHaveLength(1);
  });

  it('"allow once" is this fetch only: the next one asks again', async () => {
    answer = { approved: true, choice: 'allow-once', resolution: 'prompt' };
    const c = consent();
    expect(await c.decide(ask(A, 'https://example.com'))).toBe(true);
    expect(await c.decide(ask(A, 'https://example.com'))).toBe(true);
    expect(prompts).toHaveLength(2);
  });

  it('a refusal lasts the session (no re-prompt loop), and a restart asks again', async () => {
    const c = consent();
    expect(await c.decide(ask(A, 'https://example.com'))).toBe(false);
    expect(await c.decide(ask(A, 'https://example.com'))).toBe(false);
    expect(prompts).toHaveLength(1);
    expect(c.isDeniedThisSession(A, 'https://example.com')).toBe(true);
    answer = { approved: true, choice: 'allow-once', resolution: 'prompt' };
    expect(await consent().decide(ask(A, 'https://example.com'))).toBe(true);
    expect(prompts).toHaveLength(2);
  });

  it('a timed-out (dismissed) prompt is remembered as a refusal for the session', async () => {
    answer = { approved: false, choice: 'deny', resolution: 'timeout' };
    const c = consent();
    expect(await c.decide(ask(A, 'https://example.com'))).toBe(false);
    expect(c.isDeniedThisSession(A, 'https://example.com')).toBe(true);
  });

  it('keyed per plugin and per origin: two plugins on one origin, one plugin on two origins', async () => {
    answer = { approved: true, choice: 'allow-always', resolution: 'prompt' };
    const c = consent();
    await c.decide(ask(A, 'https://example.com'));
    expect(prompts).toHaveLength(1);
    answer = { approved: false, choice: 'deny', resolution: 'prompt' };
    expect(await c.decide(ask(B, 'https://example.com'))).toBe(false); // another plugin: asked
    expect(await c.decide(ask(A, 'https://other.example'))).toBe(false); // another origin: asked
    expect(await c.decide(ask(A, 'http://example.com'))).toBe(false); // the http origin is another origin
    expect(prompts).toHaveLength(4);
    expect(await c.decide(ask(A, 'https://example.com'))).toBe(true); // the original grant still holds
    expect(prompts).toHaveLength(4);
  });

  it('concurrent asks for the same plugin and origin share one prompt', async () => {
    let release: (r: ConsentResult) => void = () => undefined;
    const gate = new Promise<ConsentResult>((resolve) => {
      release = resolve;
    });
    const store = new PluginConsentStore(() => settings);
    let calls = 0;
    const c = new PluginWebConsent({
      store: (): PluginConsentStore => store,
      env: (): NodeJS.ProcessEnv => env,
      prompt: (): Promise<ConsentResult> => {
        calls += 1;
        return gate;
      },
    });
    const both = Promise.all([c.decide(ask(A, 'https://example.com')), c.decide(ask(A, 'https://example.com'))]);
    release({ approved: true, choice: 'allow-once', resolution: 'prompt' });
    expect(await both).toEqual([true, true]);
    expect(calls).toBe(1);
  });
});

describe('precedence', () => {
  it('the env deny beats a persisted allow (and never prompts)', async () => {
    const store = new PluginConsentStore(() => settings);
    store.allow(A, 'web', 'https://example.com');
    env = { SAS_HEADLESS_CONSENT: 'deny:web' };
    expect(await consent(store).decide(ask(A, 'https://example.com'))).toBe(false);
    expect(prompts).toHaveLength(0);
  });

  it('the env allow (Errantry) allows without a prompt; a session refusal still beats it', async () => {
    env = { SAS_HEADLESS_CONSENT: 'allow:web' };
    const c = consent();
    expect(await c.decide(ask(A, 'https://example.com'))).toBe(true);
    expect(prompts).toHaveLength(0);
    env = {};
    expect(await c.decide(ask(A, 'https://refused.example'))).toBe(false); // the user says no …
    env = { SAS_HEADLESS_CONSENT: 'allow:web' };
    expect(await c.decide(ask(A, 'https://refused.example'))).toBe(false); // … and that answer stands this session
  });

  it('a ledger session grant for this plugin and origin allows; one for another origin does not', async () => {
    ConsentLedger.getInstance().grant({ participantId: pluginParticipant(A).participantId, consentClass: 'web', target: 'https://example.com', scope: 'session', grantedBy: pluginParticipant(A) });
    const c = consent();
    expect(await c.decide(ask(A, 'https://example.com'))).toBe(true);
    expect(await c.decide(ask(A, 'https://other.example'))).toBe(false);
    expect(prompts).toHaveLength(1);
  });

  it('every decision is recorded as a consent_decision intent for plugin:<id>, with the origin', async () => {
    const store = new PluginConsentStore(() => settings);
    store.allow(A, 'web', 'https://example.com');
    await consent(store).decide(ask(A, 'https://example.com'));
    const rows = IntentLog.getInstance().query({}).filter((r) => r.tool === 'consent_decision');
    expect(rows).toHaveLength(1);
    expect(rows[0].params).toMatchObject({ consentClass: 'web', decision: 'granted', resolution: 'persisted-grant', participantId: `plugin:${A}`, target: 'https://example.com' });
  });
});

describe('the prompt', () => {
  it('title, body (hostname, the panel\'s quoted words, origin + path — never the query) and three buttons', async () => {
    await consent().decide(ask(A, 'https://example.com'));
    const req = prompts[0];
    expect(req.action).toBe('Synth V wants to read a web page');
    expect(req.message).toBe('Synth V wants to read a web page');
    expect(req.reason).toBe('example.com\n\nThe panel says: "Use this page as the lyric context"\n\nhttps://example.com/doc/page');
    expect(req.reason).not.toContain('secret');
    expect(req.choices).toEqual({ allowAlways: 'Allow always for example.com', allowOnce: 'Allow once', deny: "Don't allow" });
    expect(req).toMatchObject({ consentClass: 'web', target: 'https://example.com', tool: 'fetchUrlText', requester: pluginParticipant(A) });
  });

  it('http: says the link is not encrypted', () => {
    const t = webConsentPromptText(ask(A, 'http://example.com'));
    expect(t.body.endsWith('This link is not encrypted.')).toBe(true);
  });

  it('the purpose is cut to 200 characters with control characters stripped', () => {
    expect(sanitizePurpose('a\u0000b\nc\u202Ed')).toBe('a b c d');
    const long = sanitizePurpose('x'.repeat(500));
    expect(Array.from(long)).toHaveLength(200);
    expect(sanitizePurpose(undefined)).toBe('');
    expect(webConsentPromptText(ask(A, 'https://example.com', { purpose: '' })).body).not.toContain('The panel says');
  });
});

describe('through the real requireConsent (electron mocked)', () => {
  function real(): PluginWebConsent {
    const store = new PluginConsentStore(() => settings);
    return new PluginWebConsent({ store: (): PluginConsentStore => store, env: (): NodeJS.ProcessEnv => env });
  }

  it('with no window → denied, and NOT remembered (nobody answered)', async () => {
    mockGetAllWindows.mockReturnValue([]);
    const c = real();
    expect(await c.decide(ask(A, 'https://example.com'))).toBe(false);
    expect(mockShowMessageBox).not.toHaveBeenCalled();
    expect(c.isDeniedThisSession(A, 'https://example.com')).toBe(false);
  });

  it('the dialog: [Allow always, Allow once, Don\'t allow], Don\'t allow the default and cancel; button 0 persists', async () => {
    mockGetAllWindows.mockReturnValue([{ isDestroyed: (): boolean => false, isVisible: (): boolean => true }]);
    mockShowMessageBox.mockResolvedValueOnce({ response: 0 });
    expect(await real().decide(ask(A, 'https://example.com'))).toBe(true);
    const opts = mockShowMessageBox.mock.calls[0][1];
    expect(opts).toMatchObject({
      buttons: ['Allow always for example.com', 'Allow once', "Don't allow"],
      defaultId: 2,
      cancelId: 2,
      title: 'Synth V wants to read a web page',
      message: 'Synth V wants to read a web page',
    });
    expect(new PluginConsentStore(() => settings).isAllowed(A, 'web', 'https://example.com')).toBe(true);
    expect(await real().decide(ask(A, 'https://example.com'))).toBe(true);
    expect(mockShowMessageBox).toHaveBeenCalledTimes(1);
  });

  it('Don\'t allow (button 2) → denied for the session', async () => {
    mockGetAllWindows.mockReturnValue([{ isDestroyed: (): boolean => false, isVisible: (): boolean => true }]);
    mockShowMessageBox.mockResolvedValueOnce({ response: 2 });
    const c = real();
    expect(await c.decide(ask(A, 'https://example.com'))).toBe(false);
    expect(c.isDeniedThisSession(A, 'https://example.com')).toBe(true);
    expect(new PluginConsentStore(() => settings).isAllowed(A, 'web', 'https://example.com')).toBe(false);
  });

  it('a request without choices keeps the v1 dialog and result ({ approved } only, Cancel / Allow), and Return does not allow it', async () => {
    mockGetAllWindows.mockReturnValue([{ isDestroyed: (): boolean => false, isVisible: (): boolean => true }]);
    mockShowMessageBox.mockResolvedValueOnce({ response: 1 });
    expect(await requireConsent({ action: 'Read directory', reason: 'r', details: { path: '/tmp' } })).toEqual({ approved: true });
    expect(mockShowMessageBox.mock.calls[0][1]).toMatchObject({ buttons: ['Cancel', 'Allow'], defaultId: 0, cancelId: 0, message: 'Read directory' });
  });

  it('ERRANTRY_AUTO_CONSENT approves once without a dialog (nothing persisted)', async () => {
    process.env.ERRANTRY_AUTO_CONSENT = '1';
    expect(await real().decide(ask(A, 'https://example.com'))).toBe(true);
    expect(mockShowMessageBox).not.toHaveBeenCalled();
    expect(new PluginConsentStore(() => settings).isAllowed(A, 'web', 'https://example.com')).toBe(false);
  });
});
