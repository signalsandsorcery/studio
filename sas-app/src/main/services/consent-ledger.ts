/**
 * ConsentLedger — consent classes at the registry gate (chat-to-DAW M0, S-392; design D invariant 7).
 *
 * A tool that declares `ToolDefinition.consentClass` is checked HERE by `ToolRegistry.execute()` before its handler
 * runs. The ledger answers one of three things:
 * - `deny`: refused at the gate, the handler never runs (only `SAS_HEADLESS_CONSENT="deny:…"` says this in M0);
 * - `allow`: the handler's `requireConsent()` returns approved WITHOUT the modal (an env allow, or a run / session
 *   grant held by this participant for this class);
 * - `ask`: nothing decided — the handler's `requireConsent()` shows today's modal, unchanged (120 s timeout, headless =
 *   denied, `ERRANTRY_AUTO_CONSENT=1` approves).
 *
 * With no env and no grants (every existing install and test) the answer is always `ask`: today's prompt UX exactly.
 *
 * Grants are keyed (participant, class, target) — `target` optional: S-395 passes a URL origin for `web`
 * (`scheme://hostname[:port]`, lowercase punycode, default port omitted). A grant for one target never covers another,
 * and a grant without a target never covers a targeted request (nor the reverse). Grants are scoped to a run (dropped when the run ends) or to the session (this app
 * boot; in memory only). There is NO "remember forever" scope in M0. Grants are created only programmatically (the
 * M1 consent card); the HTTP door exposes them read-only, so an agent can never grant itself consent. `paid` is never
 * grantable and ignores env allows: it re-asks per purchase. So is `capture`: a recording is asked about each time, and
 * the policy can only forbid it (`ToolDefinition.opensInput`).
 *
 * Every decision that is consumed (a grant used, a modal answered, a policy denial) and every grant / revoke is
 * recorded as an intent in the intent log (`consent_decision`, `consent_grant`, `consent_revoke`) and announced as a
 * `consent:decided` domain event.
 */
import { AsyncLocalStorage } from 'async_hooks';
import * as crypto from 'crypto';
import { type Actor, SYSTEM_ACTOR } from '../../shared/types/actor';
import { CONSENT_CLASSES, type ConsentClass } from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { IntentLog } from './intent-log';
import { DomainEventBus } from './domain-event-bus';

/** The env var an eval / headless launch sets: `allow:shell,web;deny:install`. */
export const HEADLESS_CONSENT_ENV = 'SAS_HEADLESS_CONSENT';

/** Classes that are never granted ahead of time (re-ask per occurrence). */
export const NEVER_PREGRANTED: ReadonlySet<ConsentClass> = new Set<ConsentClass>(['paid', 'capture']);

/** What a refusal under `deny:capture` says. Null: an input may be opened (a recording still asks each time). */
export function captureDenied(): string | null {
  return parseHeadlessConsent(process.env[HEADLESS_CONSENT_ENV]).deny.has('capture')
    ? `Studio was started with ${HEADLESS_CONSENT_ENV}=deny:capture, so it opens no audio input. Nothing was recorded or changed.` : null;
}

export type ConsentGrantScope = 'run' | 'session';

export interface ConsentGrant {
  grantId: string;
  participantId: string;
  consentClass: ConsentClass;
  /** What the grant is for within the class (e.g. a URL origin for `web`); absent = the untargeted grant. */
  target?: string;
  scope: ConsentGrantScope;
  /** Set for `scope: 'run'`. */
  runId?: string;
  grantedBy: Actor;
  grantedAt: string;
}

export type ConsentDecisionSource =
  | 'headless-env-deny'
  | 'headless-env-allow'
  | 'run-grant'
  | 'session-grant'
  | 'none';

export interface ConsentGateDecision {
  decision: 'allow' | 'deny' | 'ask';
  source: ConsentDecisionSource;
  grantId?: string;
}

/** How a consumed decision was reached (the gate's source, or what the modal layer did). */
export type ConsentResolution =
  | Exclude<ConsentDecisionSource, 'none'>
  | 'prompt'
  | 'auto_consent_env'
  | 'headless'
  | 'timeout'
  | 'dialog_error'
  /** S-395: a plugin's remembered "allow always" for this target (`PluginConsentStore`). */
  | 'persisted-grant'
  /** S-395: this session already refused this plugin this target (no re-prompt until a restart). */
  | 'session-deny';

export interface HeadlessConsentPolicy {
  allow: ReadonlySet<ConsentClass>;
  deny: ReadonlySet<ConsentClass>;
  /** Tokens that were not understood (reported, never fatal). */
  ignored: string[];
}

function isConsentClass(value: string): value is ConsentClass {
  return (CONSENT_CLASSES as readonly string[]).includes(value);
}

/**
 * Parse `SAS_HEADLESS_CONSENT`. Grammar: clauses separated by `;`, each `allow:<c>[,<c>…]` or `deny:<c>[,<c>…]`.
 * Unknown verbs / classes are ignored (and listed in `ignored`); a class in both lists is denied; `paid` and `capture`
 * are never allowed this way.
 */
export function parseHeadlessConsent(raw: string | undefined): HeadlessConsentPolicy {
  const allow = new Set<ConsentClass>();
  const deny = new Set<ConsentClass>();
  const ignored: string[] = [];
  for (const clause of String(raw ?? '').split(';')) {
    const trimmed = clause.trim();
    if (trimmed === '') continue;
    const colon = trimmed.indexOf(':');
    const verb = colon >= 0 ? trimmed.slice(0, colon).trim().toLowerCase() : '';
    if (verb !== 'allow' && verb !== 'deny') {
      ignored.push(trimmed);
      continue;
    }
    for (const token of trimmed.slice(colon + 1).split(',')) {
      const cls = token.trim().toLowerCase();
      if (cls === '') continue;
      if (!isConsentClass(cls)) {
        ignored.push(`${verb}:${cls}`);
        continue;
      }
      if (verb === 'deny') deny.add(cls);
      else if (NEVER_PREGRANTED.has(cls)) ignored.push(`allow:${cls}`);
      else allow.add(cls);
    }
  }
  for (const cls of deny) allow.delete(cls);
  return { allow, deny, ignored };
}

/** What the registry hands the handler for the duration of one tool call (see `runWithConsentScope`). */
export interface ConsentScope {
  tool: string;
  actor: Actor;
  intentId: string;
  projectId: string | null;
  /** Set when the tool declares a consent class. */
  consentClass?: ConsentClass;
  /** The gate's answer for this call (set with `consentClass`). */
  gate?: ConsentGateDecision;
  /** Set when this call needed a person's answer and there was no window to ask in. */
  nobodyAsked?: boolean;
}

const consentScopeStorage = new AsyncLocalStorage<ConsentScope>();

/** Run `fn` with the consent scope of one tool call (nested calls get their own scope). */
export function runWithConsentScope<R>(scope: ConsentScope, fn: () => Promise<R>): Promise<R> {
  return consentScopeStorage.run(scope, fn);
}

/** The consent scope of the tool call we are inside, if any. */
export function currentConsentScope(): ConsentScope | undefined {
  return consentScopeStorage.getStore();
}

export interface RecordDecisionInput {
  consentClass: ConsentClass;
  granted: boolean;
  resolution: ConsentResolution;
  /** The tool the consent was for. */
  tool: string;
  /** Who asked (the participant the consent is for). */
  requester: Actor;
  /** Who decided: the local owner for a modal answer, the system for policy / env / timeouts. */
  decider: Actor;
  projectId: string | null;
  /** The tool call's intent. */
  forIntentId?: string;
  grantId?: string;
  /** The request's target within the class, when it had one. */
  target?: string;
}

export interface GrantInput {
  participantId: string;
  consentClass: ConsentClass;
  /** Optional target within the class (see {@link ConsentGrant.target}). */
  target?: string;
  scope: ConsentGrantScope;
  runId?: string;
  grantedBy: Actor;
  projectId?: string | null;
}

/** Revoke by key: an absent `target` matches only untargeted grants. */
export interface RevokeKey {
  participantId: string;
  consentClass: ConsentClass;
  target?: string;
  scope?: ConsentGrantScope;
  runId?: string;
}

export class ConsentLedger {
  private static instance: ConsentLedger | null = null;
  private grants: ConsentGrant[] = [];

  static getInstance(): ConsentLedger {
    if (!ConsentLedger.instance) ConsentLedger.instance = new ConsentLedger();
    return ConsentLedger.instance;
  }

  /** Test seam: a fresh ledger (no grants). */
  static resetForTests(): ConsentLedger {
    ConsentLedger.instance = new ConsentLedger();
    return ConsentLedger.instance;
  }

  /** The env policy, read at call time (tests and launchers can change it). */
  policy(env: NodeJS.ProcessEnv = process.env): HeadlessConsentPolicy {
    return parseHeadlessConsent(env[HEADLESS_CONSENT_ENV]);
  }

  /**
   * The gate's answer for one call. Precedence: env deny → env allow → a run grant (the actor's run) → a session
   * grant (the actor's participant) → ask.
   */
  decide(input: { consentClass: ConsentClass; actor?: Actor; target?: string; env?: NodeJS.ProcessEnv }): ConsentGateDecision {
    const policy = this.policy(input.env);
    if (policy.deny.has(input.consentClass)) return { decision: 'deny', source: 'headless-env-deny' };
    if (policy.allow.has(input.consentClass)) return { decision: 'allow', source: 'headless-env-allow' };
    const actor = input.actor;
    if (actor && !NEVER_PREGRANTED.has(input.consentClass)) {
      const runGrant = actor.runId
        ? this.grants.find(
            (g: ConsentGrant) =>
              g.scope === 'run' &&
              g.runId === actor.runId &&
              g.participantId === actor.participantId &&
              g.consentClass === input.consentClass &&
              g.target === input.target
          )
        : undefined;
      if (runGrant) return { decision: 'allow', source: 'run-grant', grantId: runGrant.grantId };
      const sessionGrant = this.grants.find(
        (g: ConsentGrant) =>
          g.scope === 'session' &&
          g.participantId === actor.participantId &&
          g.consentClass === input.consentClass &&
          g.target === input.target
      );
      if (sessionGrant) return { decision: 'allow', source: 'session-grant', grantId: sessionGrant.grantId };
    }
    return { decision: 'ask', source: 'none' };
  }

  /** Grant a class to a participant for a run or the session. Recorded as an intent. Throws on an invalid grant. */
  grant(input: GrantInput): ConsentGrant {
    if (!isConsentClass(input.consentClass)) throw new Error(`unknown consent class: ${String(input.consentClass)}`);
    if (NEVER_PREGRANTED.has(input.consentClass)) {
      throw new Error(`consent class '${input.consentClass}' is never granted ahead of time (it re-asks every time)`);
    }
    if (input.scope === 'run' && (!input.runId || input.runId.trim() === '')) {
      throw new Error('a run grant needs a runId');
    }
    if (input.scope !== 'run' && input.scope !== 'session') throw new Error(`unknown grant scope: ${String(input.scope)}`);
    if (input.target !== undefined && input.target.trim() === '') throw new Error('a grant target must be non-empty');
    const grant: ConsentGrant = {
      grantId: `cg_${crypto.randomUUID()}`,
      participantId: input.participantId,
      consentClass: input.consentClass,
      ...(input.target !== undefined ? { target: input.target } : {}),
      scope: input.scope,
      ...(input.scope === 'run' ? { runId: input.runId } : {}),
      grantedBy: input.grantedBy,
      grantedAt: new Date().toISOString(),
    };
    this.grants.push(grant);
    IntentLog.getInstance().begin({
      projectId: input.projectId ?? null,
      actor: input.grantedBy,
      tool: 'consent_grant',
      params: { ...grant, grantedBy: undefined },
      status: 'applied',
      // S-731 (#74 ruling 3): a consent audit record never goes into a (shareable) song package.
      outOfSong: true,
    });
    return grant;
  }

  /**
   * Revoke by grant id, or by key (participant, class, target — an absent target matches only untargeted grants;
   * `scope` / `runId` narrow it). Each revoked grant is recorded as an intent. Returns whether anything was revoked.
   */
  revoke(which: string | RevokeKey, by: Actor = SYSTEM_ACTOR): boolean {
    const match =
      typeof which === 'string'
        ? (g: ConsentGrant): boolean => g.grantId === which
        : (g: ConsentGrant): boolean =>
            g.participantId === which.participantId &&
            g.consentClass === which.consentClass &&
            g.target === which.target &&
            (which.scope === undefined || g.scope === which.scope) &&
            (which.runId === undefined || g.runId === which.runId);
    const removed = this.grants.filter(match);
    if (removed.length === 0) return false;
    this.grants = this.grants.filter((g: ConsentGrant) => !match(g));
    for (const g of removed) {
      IntentLog.getInstance().begin({
        projectId: null,
        actor: by,
        tool: 'consent_revoke',
        outOfSong: true,
        params: {
          grantId: g.grantId,
          participantId: g.participantId,
          consentClass: g.consentClass,
          target: g.target,
          scope: g.scope,
          runId: g.runId,
        },
        status: 'applied',
      });
    }
    return true;
  }

  /** A run ended: its run-scoped grants go with it (not an intent of its own; the run's end is). */
  clearRunGrants(runId: string): number {
    const before = this.grants.length;
    this.grants = this.grants.filter((g: ConsentGrant) => !(g.scope === 'run' && g.runId === runId));
    return before - this.grants.length;
  }

  listGrants(): ConsentGrant[] {
    return this.grants.map((g: ConsentGrant) => ({ ...g }));
  }

  /**
   * Record a consumed decision as an intent (invariant 7) and announce it as `consent:decided`. Never throws: the
   * intent log swallows its own errors and the bus isolates listeners.
   */
  recordDecision(input: RecordDecisionInput): void {
    const decision = input.granted ? 'granted' : 'denied';
    const handle = IntentLog.getInstance().begin({
      projectId: input.projectId,
      actor: input.decider,
      tool: 'consent_decision',
      outOfSong: true,
      params: {
        consentClass: input.consentClass,
        decision,
        resolution: input.resolution,
        forTool: input.tool,
        forIntentId: input.forIntentId,
        participantId: input.requester.participantId,
        runId: input.requester.runId,
        grantId: input.grantId,
        target: input.target,
      },
      status: 'applied',
    });
    try {
      const event = makeDomainEvent(
        'consent:decided',
        {
          consentClass: input.consentClass,
          decision,
          resolution: input.resolution,
          tool: input.tool,
          participantId: input.requester.participantId,
          runId: input.requester.runId ?? null,
        },
        { actor: input.decider }
      );
      DomainEventBus.getInstance().emit({ ...event, intentId: handle.intentId });
    } catch (err: unknown) {
      console.warn('[ConsentLedger] consent:decided emit failed:', err instanceof Error ? err.message : String(err));
    }
  }
}
