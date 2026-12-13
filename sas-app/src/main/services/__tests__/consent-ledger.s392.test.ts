/**
 * @jest-environment node
 *
 * S-392: the ConsentLedger — the SAS_HEADLESS_CONSENT grammar, run / session grants per participant per class,
 * `paid` never pre-granted, and every grant / revoke / consumed decision recorded as an intent + `consent:decided`.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { ConsentLedger, parseHeadlessConsent } from '../consent-ledger';
import { IntentLog, MemoryIntentStore } from '../intent-log';
import { EventStream } from '../event-stream';
import { DomainEventBus } from '../domain-event-bus';
import { LOCAL_OWNER_ACTOR, SYSTEM_ACTOR, type Actor } from '../../../shared/types/actor';
import type { DomainEvent } from '../../../shared/types/domain-events';

const AGENT: Actor = { participantId: 'door:abc', kind: 'agent', surface: 'cli', verified: true, runId: 'run_1' };
const OTHER: Actor = { participantId: 'door:zzz', kind: 'agent', surface: 'cli', verified: true, runId: 'run_1' };

describe('parseHeadlessConsent', () => {
  it('reads allow / deny clauses', () => {
    const p = parseHeadlessConsent('allow:shell,web;deny:install');
    expect([...p.allow].sort()).toEqual(['shell', 'web']);
    expect([...p.deny]).toEqual(['install']);
    expect(p.ignored).toEqual([]);
  });

  it('empty / unset → nothing decided', () => {
    for (const raw of [undefined, '', ' ; ']) {
      const p = parseHeadlessConsent(raw);
      expect(p.allow.size + p.deny.size).toBe(0);
    }
  });

  it('ignores unknown verbs and classes, deny wins over allow, paid is never allowed', () => {
    const p = parseHeadlessConsent(' ALLOW: Shell , paid, telepathy ; deny:shell; maybe:web ');
    expect(p.allow.has('shell')).toBe(false);
    expect(p.deny.has('shell')).toBe(true);
    expect(p.allow.has('paid')).toBe(false);
    expect(p.ignored).toEqual(expect.arrayContaining(['allow:paid', 'allow:telepathy', 'maybe:web']));
  });
});

describe('ConsentLedger', () => {
  let ledger: ConsentLedger;
  let events: DomainEvent[];
  let unsub: () => void;
  const env = (v?: string): NodeJS.ProcessEnv => (v === undefined ? {} : { SAS_HEADLESS_CONSENT: v });

  beforeEach(() => {
    ledger = ConsentLedger.resetForTests();
    IntentLog.resetForTests(new MemoryIntentStore());
    EventStream.resetForTests({ streamId: 'consent' });
    events = [];
    unsub = DomainEventBus.getInstance().subscribeAll((e: DomainEvent) => events.push(e));
  });
  afterEach(() => unsub());

  it('asks when nothing is decided (today\'s behaviour)', () => {
    expect(ledger.decide({ consentClass: 'shell', actor: AGENT, env: env() })).toEqual({ decision: 'ask', source: 'none' });
  });

  it('env deny beats env allow and grants; env allow beats grants', () => {
    ledger.grant({ participantId: AGENT.participantId, consentClass: 'shell', scope: 'session', grantedBy: LOCAL_OWNER_ACTOR });
    expect(ledger.decide({ consentClass: 'shell', actor: AGENT, env: env('deny:shell') }).decision).toBe('deny');
    expect(ledger.decide({ consentClass: 'shell', actor: AGENT, env: env('allow:shell') })).toEqual({
      decision: 'allow',
      source: 'headless-env-allow',
    });
  });

  it('reads the env at call time', () => {
    const prev = process.env.SAS_HEADLESS_CONSENT;
    try {
      process.env.SAS_HEADLESS_CONSENT = 'deny:web';
      expect(ledger.decide({ consentClass: 'web' }).decision).toBe('deny');
      delete process.env.SAS_HEADLESS_CONSENT;
      expect(ledger.decide({ consentClass: 'web' }).decision).toBe('ask');
    } finally {
      if (prev === undefined) delete process.env.SAS_HEADLESS_CONSENT;
      else process.env.SAS_HEADLESS_CONSENT = prev;
    }
  });

  it('a run grant covers only that participant in that run, and ends with the run', () => {
    const g = ledger.grant({ participantId: AGENT.participantId, consentClass: 'web', scope: 'run', runId: 'run_1', grantedBy: LOCAL_OWNER_ACTOR });
    expect(ledger.decide({ consentClass: 'web', actor: AGENT, env: env() })).toEqual({ decision: 'allow', source: 'run-grant', grantId: g.grantId });
    expect(ledger.decide({ consentClass: 'web', actor: OTHER, env: env() }).decision).toBe('ask');
    expect(ledger.decide({ consentClass: 'web', actor: { ...AGENT, runId: 'run_2' }, env: env() }).decision).toBe('ask');
    expect(ledger.decide({ consentClass: 'shell', actor: AGENT, env: env() }).decision).toBe('ask');
    expect(ledger.clearRunGrants('run_1')).toBe(1);
    expect(ledger.decide({ consentClass: 'web', actor: AGENT, env: env() }).decision).toBe('ask');
  });

  it('a session grant covers the participant in any run', () => {
    ledger.grant({ participantId: AGENT.participantId, consentClass: 'download', scope: 'session', grantedBy: LOCAL_OWNER_ACTOR });
    expect(ledger.decide({ consentClass: 'download', actor: { ...AGENT, runId: undefined }, env: env() }).source).toBe('session-grant');
    expect(ledger.decide({ consentClass: 'download', actor: OTHER, env: env() }).decision).toBe('ask');
  });

  it('targets are isolated: a grant for one target never covers another, nor an untargeted request (and vice versa)', () => {
    const a = 'https://example.com';
    const b = 'https://example.com:8443';
    const g = ledger.grant({ participantId: AGENT.participantId, consentClass: 'web', target: a, scope: 'session', grantedBy: LOCAL_OWNER_ACTOR });
    expect(g.target).toBe(a);
    expect(ledger.decide({ consentClass: 'web', actor: AGENT, target: a, env: env() })).toEqual({ decision: 'allow', source: 'session-grant', grantId: g.grantId });
    expect(ledger.decide({ consentClass: 'web', actor: AGENT, target: b, env: env() }).decision).toBe('ask');
    expect(ledger.decide({ consentClass: 'web', actor: AGENT, env: env() }).decision).toBe('ask');
    expect(ledger.decide({ consentClass: 'web', actor: OTHER, target: a, env: env() }).decision).toBe('ask');
    // An untargeted grant does not cover a targeted request.
    ledger.grant({ participantId: AGENT.participantId, consentClass: 'web', scope: 'run', runId: 'run_1', grantedBy: LOCAL_OWNER_ACTOR });
    expect(ledger.decide({ consentClass: 'web', actor: AGENT, env: env() }).source).toBe('run-grant');
    expect(ledger.decide({ consentClass: 'web', actor: AGENT, target: b, env: env() }).decision).toBe('ask');
    // Revoke by key: the untargeted key leaves the targeted grant alone, and vice versa.
    expect(ledger.revoke({ participantId: AGENT.participantId, consentClass: 'web' })).toBe(true);
    expect(ledger.listGrants().map((x) => x.target)).toEqual([a]);
    expect(ledger.revoke({ participantId: AGENT.participantId, consentClass: 'web', target: b })).toBe(false);
    expect(ledger.revoke({ participantId: AGENT.participantId, consentClass: 'web', target: a })).toBe(true);
    expect(ledger.listGrants()).toEqual([]);
    const revokes = IntentLog.getInstance().query({}).filter((r) => r.tool === 'consent_revoke');
    expect(revokes.map((r) => (r.params as { target?: string }).target)).toEqual([undefined, a]);
    expect(() => ledger.grant({ participantId: 'p', consentClass: 'web', target: ' ', scope: 'session', grantedBy: LOCAL_OWNER_ACTOR })).toThrow(/target/);
  });

  it('no target (undefined) behaves exactly as before: grants, decide and revoke by id', () => {
    const g = ledger.grant({ participantId: AGENT.participantId, consentClass: 'shell', scope: 'session', grantedBy: LOCAL_OWNER_ACTOR });
    expect(g).not.toHaveProperty('target');
    expect(ledger.decide({ consentClass: 'shell', actor: AGENT, env: env() })).toEqual({ decision: 'allow', source: 'session-grant', grantId: g.grantId });
    expect(ledger.decide({ consentClass: 'shell', actor: AGENT, target: undefined, env: env() }).decision).toBe('allow');
    expect(ledger.revoke(g.grantId)).toBe(true);
    expect(ledger.decide({ consentClass: 'shell', actor: AGENT, env: env() }).decision).toBe('ask');
  });

  it('refuses invalid grants: paid, a run grant without a run, an unknown class', () => {
    expect(() => ledger.grant({ participantId: 'p', consentClass: 'paid', scope: 'session', grantedBy: LOCAL_OWNER_ACTOR })).toThrow(/never granted/);
    expect(() => ledger.grant({ participantId: 'p', consentClass: 'web', scope: 'run', grantedBy: LOCAL_OWNER_ACTOR })).toThrow(/runId/);
    expect(() =>
      ledger.grant({ participantId: 'p', consentClass: 'mind' as unknown as 'web', scope: 'session', grantedBy: LOCAL_OWNER_ACTOR })
    ).toThrow(/unknown consent class/);
    expect(ledger.listGrants()).toEqual([]);
  });

  it('records grants and revokes as intents', () => {
    const g = ledger.grant({ participantId: AGENT.participantId, consentClass: 'screen', scope: 'session', grantedBy: LOCAL_OWNER_ACTOR });
    expect(ledger.revoke(g.grantId)).toBe(true);
    expect(ledger.revoke(g.grantId)).toBe(false);
    const rows = IntentLog.getInstance().query({});
    expect(rows.map((r) => [r.tool, r.status])).toEqual([
      ['consent_grant', 'applied'],
      ['consent_revoke', 'applied'],
    ]);
    expect(rows[0].actor).toEqual(LOCAL_OWNER_ACTOR);
    expect(rows[0].params).toMatchObject({ participantId: AGENT.participantId, consentClass: 'screen', scope: 'session' });
  });

  it('records a consumed decision as an intent and a consent:decided event', () => {
    ledger.recordDecision({
      consentClass: 'shell',
      granted: false,
      resolution: 'headless',
      tool: 'shell_exec',
      requester: AGENT,
      decider: SYSTEM_ACTOR,
      projectId: 'p1',
      forIntentId: 'int_x',
    });
    const [row] = IntentLog.getInstance().query({});
    expect(row).toMatchObject({
      tool: 'consent_decision',
      status: 'applied',
      projectId: 'p1',
      actor: SYSTEM_ACTOR,
      params: { consentClass: 'shell', decision: 'denied', resolution: 'headless', forTool: 'shell_exec', forIntentId: 'int_x', participantId: 'door:abc', runId: 'run_1' },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'consent:decided',
      intentId: row.intentId,
      actor: SYSTEM_ACTOR,
      seq: expect.any(Number),
      payload: { consentClass: 'shell', decision: 'denied', tool: 'shell_exec', participantId: 'door:abc', runId: 'run_1' },
    });
  });
});
