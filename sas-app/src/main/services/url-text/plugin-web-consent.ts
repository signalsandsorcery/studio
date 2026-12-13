/**
 * PluginWebConsent — may THIS plugin read from THIS origin? (S-395, SDK 3.23.0 `fetchUrlText`; S-392's `web` class.)
 *
 * Keyed (participant `plugin:<pluginId>`, class `web`, target = the URL origin). Precedence, first match wins:
 *   1. an env deny (`SAS_HEADLESS_CONSENT=deny:web`)                         → denied
 *   2. a refusal remembered for this session (incl. a dismissed / timed-out prompt) → denied, no re-prompt loop
 *   3. a persisted "allow always" (`PluginConsentStore`, host-only)           → allowed
 *   4. the ledger: an env allow (Errantry) or a run / session grant for this plugin and origin → allowed
 *   5. ask: `requireConsent` with class `web` — the S-392 modal (single-slot mutex, 120 s timeout that denies, no
 *      window = denied). Never `confirmAction`, which approves with no window or on an error.
 * No grant bypasses the capability, scheme or address checks: those run before this is asked.
 *
 * Concurrent asks for the same plugin and origin share one prompt. A refusal is remembered for the session only (the
 * user can change their mind after a restart); "Allow always" is remembered in the store; "Allow once" is this fetch.
 * Every decision is recorded as a `consent_decision` intent (the modal's by `requireConsent`, the rest here).
 */
import { ConsentLedger, type ConsentResolution } from '../consent-ledger';
import { requireConsent, type ConsentRequest, type ConsentResult } from '../agent-consent';
import { PluginConsentStore } from '../plugin-consent-store';
import { SYSTEM_ACTOR, type Actor } from '../../../shared/types/actor';

/** Most characters of the plugin's `purpose` shown in the prompt. */
export const PURPOSE_MAX_CHARS = 200;

export interface WebConsentAsk {
  pluginId: string;
  /** The manifest's display name (the prompt's title). */
  displayName: string;
  /** The plugin's own one-line reason; shown quoted, as the plugin's words. */
  purpose: string;
  origin: string;
  hostname: string;
  url: URL;
  insecure: boolean;
}

export type WebConsentPrompt = (request: ConsentRequest) => Promise<ConsentResult>;

export interface PluginWebConsentDeps {
  store?: () => PluginConsentStore;
  ledger?: () => ConsentLedger;
  prompt?: WebConsentPrompt;
  env?: () => NodeJS.ProcessEnv;
}

/** The participant a plugin's own (panel-driven) requests run as. */
export function pluginParticipant(pluginId: string): Actor {
  return { participantId: `plugin:${pluginId}`, kind: 'system', surface: 'plugin', verified: true };
}

/** The plugin's purpose as the prompt shows it: control characters stripped, whitespace folded, at most 200 chars. */
export function sanitizePurpose(purpose: unknown): string {
  if (typeof purpose !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const clean = purpose.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  return chars.length > PURPOSE_MAX_CHARS ? `${chars.slice(0, PURPOSE_MAX_CHARS - 1).join('')}…` : clean;
}

/** The prompt's wording (S-395 host brief §3). */
export function webConsentPromptText(ask: WebConsentAsk): { title: string; body: string; labels: { allowAlways: string; allowOnce: string; deny: string } } {
  const title = `${ask.displayName} wants to read a web page`;
  const purpose = sanitizePurpose(ask.purpose);
  const lines = [ask.hostname, ''];
  if (purpose) lines.push(`The panel says: "${purpose}"`, '');
  lines.push(`${ask.origin}${ask.url.pathname}`);
  if (ask.insecure) lines.push('', 'This link is not encrypted.');
  return {
    title,
    body: lines.join('\n'),
    labels: { allowAlways: `Allow always for ${ask.hostname}`, allowOnce: 'Allow once', deny: "Don't allow" },
  };
}

function keyOf(pluginId: string, origin: string): string {
  return `${pluginId}\u0000${origin}`;
}

export class PluginWebConsent {
  private static instance: PluginWebConsent | null = null;
  private readonly sessionDenies = new Set<string>();
  private readonly inFlight = new Map<string, Promise<boolean>>();

  constructor(private readonly deps: PluginWebConsentDeps = {}) {}

  static getInstance(): PluginWebConsent {
    if (!PluginWebConsent.instance) PluginWebConsent.instance = new PluginWebConsent();
    return PluginWebConsent.instance;
  }

  /** Test seam: a fresh singleton (no session denies) with the given seams. */
  static resetForTests(deps: PluginWebConsentDeps = {}): PluginWebConsent {
    PluginWebConsent.instance = new PluginWebConsent(deps);
    return PluginWebConsent.instance;
  }

  private store(): PluginConsentStore {
    return this.deps.store ? this.deps.store() : PluginConsentStore.getInstance();
  }

  private ledger(): ConsentLedger {
    return this.deps.ledger ? this.deps.ledger() : ConsentLedger.getInstance();
  }

  private env(): NodeJS.ProcessEnv {
    return this.deps.env ? this.deps.env() : process.env;
  }

  /** Whether this session has refused `pluginId` this origin. */
  isDeniedThisSession(pluginId: string, origin: string): boolean {
    return this.sessionDenies.has(keyOf(pluginId, origin));
  }

  /** Allowed? Resolves, never rejects (an internal error is a refusal). Concurrent same-key asks share one answer. */
  decide(ask: WebConsentAsk): Promise<boolean> {
    const key = keyOf(ask.pluginId, ask.origin);
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const run = this.decideOnce(ask)
      .catch((err: unknown): boolean => {
        console.warn('[PluginWebConsent] consent failed; treating it as a refusal:', err instanceof Error ? err.message : String(err));
        return false;
      })
      .finally(() => {
        if (this.inFlight.get(key) === run) this.inFlight.delete(key);
      });
    this.inFlight.set(key, run);
    return run;
  }

  private async decideOnce(ask: WebConsentAsk): Promise<boolean> {
    const key = keyOf(ask.pluginId, ask.origin);
    const actor = pluginParticipant(ask.pluginId);
    const ledger = this.ledger();
    const env = this.env();

    if (ledger.policy(env).deny.has('web')) {
      this.record(ledger, ask, actor, false, 'headless-env-deny');
      return false;
    }
    if (this.sessionDenies.has(key)) {
      this.record(ledger, ask, actor, false, 'session-deny');
      return false;
    }
    if (this.store().isAllowed(ask.pluginId, 'web', ask.origin)) {
      this.record(ledger, ask, actor, true, 'persisted-grant');
      return true;
    }
    const gate = ledger.decide({ consentClass: 'web', actor, target: ask.origin, env });
    if (gate.decision === 'allow' && gate.source !== 'none') {
      this.record(ledger, ask, actor, true, gate.source, gate.grantId);
      return true;
    }

    const text = webConsentPromptText(ask);
    const prompt = this.deps.prompt ?? requireConsent;
    const result = await prompt({
      action: text.title,
      message: text.title,
      reason: text.body,
      details: {},
      consentClass: 'web',
      target: ask.origin,
      choices: text.labels,
      requester: actor,
      tool: 'fetchUrlText',
    });
    if (result.approved) {
      if (result.choice === 'allow-always') this.store().allow(ask.pluginId, 'web', ask.origin);
      return true;
    }
    // The user said no, or let the prompt lapse: remember it for this session. A refusal that no one answered (no
    // window, a dialog error, a policy) is not the user's answer and is not remembered.
    if (result.resolution === undefined || result.resolution === 'prompt' || result.resolution === 'timeout') {
      this.sessionDenies.add(key);
    }
    return false;
  }

  private record(
    ledger: ConsentLedger,
    ask: WebConsentAsk,
    actor: Actor,
    granted: boolean,
    resolution: ConsentResolution,
    grantId?: string
  ): void {
    try {
      ledger.recordDecision({
        consentClass: 'web',
        granted,
        resolution,
        tool: 'fetchUrlText',
        requester: actor,
        decider: SYSTEM_ACTOR,
        projectId: null,
        target: ask.origin,
        ...(grantId !== undefined ? { grantId } : {}),
      });
    } catch {
      /* recording never changes the answer */
    }
  }
}
