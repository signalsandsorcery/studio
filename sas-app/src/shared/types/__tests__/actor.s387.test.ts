/**
 * S-387 compat guard: the structured Actor must reproduce today's provenance exactly.
 * `legacyResolveProvenance` below is a frozen copy of `SASApiServer.resolveProvenance` as of a6b67798; every header
 * combination must map to the same provenance through `legacyProvenance(actorForHttpRequest(...))`, with or without
 * a verified token (mgmt's ruling on D-185: a token verifies WHO, it never changes gating in M0).
 */
import type { Provenance } from '../domain-events';
import {
  LOCAL_OWNER_ACTOR,
  SYSTEM_ACTOR,
  actorForHttpRequest,
  actorFromProvenance,
  isActor,
  legacyProvenance,
} from '../actor';

function legacyResolveProvenance(headers: { provenance?: string; ua?: string }): Provenance {
  const header = String(headers.provenance ?? '').toLowerCase();
  if (header === 'agent' || header === 'cli' || header === 'system') {
    return header as Provenance;
  }
  const ua = String(headers.ua ?? '').toLowerCase();
  if (ua.includes('sas-cli')) return 'cli';
  return 'agent';
}

const PROVENANCE_HEADERS: Array<string | undefined> = [undefined, '', 'agent', 'AGENT', 'cli', 'Cli', 'system', 'user', 'bogus'];
const USER_AGENTS: Array<string | undefined> = [undefined, '', 'node', 'axios/1.7.2', 'sas-cli/1.0', 'SAS-CLI', 'curl/8.4.0'];

describe('Actor ↔ legacy provenance (S-387)', () => {
  it('actorFromProvenance is inverted exactly by legacyProvenance', () => {
    for (const p of ['user', 'agent', 'cli', 'system'] as const) {
      expect(legacyProvenance(actorFromProvenance(p))).toBe(p);
    }
    expect(actorFromProvenance('user')).toBe(LOCAL_OWNER_ACTOR);
    expect(actorFromProvenance('system')).toBe(SYSTEM_ACTOR);
  });

  it.each(PROVENANCE_HEADERS.flatMap((p) => USER_AGENTS.map((ua) => [p, ua] as const)))(
    'HTTP X-Provenance=%p UA=%p → the pre-S-387 provenance, token or not',
    (provenance, ua) => {
      const want = legacyResolveProvenance({ provenance, ua });
      const tokenless = actorForHttpRequest({ provenanceHeader: provenance, userAgent: ua });
      const verified = actorForHttpRequest({ provenanceHeader: provenance, userAgent: ua, tokenParticipantId: 'local:cli-door' });
      expect(legacyProvenance(tokenless)).toBe(want);
      expect(legacyProvenance(verified)).toBe(want);
      expect(tokenless.verified).toBe(false);
      expect(verified.verified).toBe(true);
      expect(verified.participantId).toBe('local:cli-door');
      expect(tokenless.participantId).toMatch(/^anonymous:/);
    }
  );

  it('the HTTP door never produces user provenance', () => {
    for (const p of PROVENANCE_HEADERS) for (const ua of USER_AGENTS) {
      expect(legacyProvenance(actorForHttpRequest({ provenanceHeader: p, userAgent: ua }))).not.toBe('user');
    }
  });

  it('records run and on-behalf-of hints without changing the gating', () => {
    const a = actorForHttpRequest({ provenanceHeader: 'agent', runId: 'run_1', onBehalfOf: 'local:owner' });
    expect(a).toEqual({ participantId: 'anonymous:http', kind: 'agent', surface: 'http', verified: false, runId: 'run_1', onBehalfOf: 'local:owner' });
    expect(legacyProvenance(a)).toBe('agent');
  });

  it('legacyProvenance covers every kind × surface', () => {
    expect(legacyProvenance({ participantId: 'p', kind: 'human', surface: 'plugin', verified: true })).toBe('user');
    expect(legacyProvenance({ participantId: 'p', kind: 'agent', surface: 'plugin', verified: true })).toBe('agent');
    expect(legacyProvenance({ participantId: 'p', kind: 'system', surface: 'plugin', verified: true })).toBe('system');
    expect(legacyProvenance({ participantId: 'p', kind: 'human', surface: 'cli', verified: true })).toBe('cli');
    expect(legacyProvenance({ participantId: 'p', kind: 'agent', surface: 'mcp', verified: false })).toBe('agent');
  });

  it('isActor validates the shape', () => {
    expect(isActor(SYSTEM_ACTOR)).toBe(true);
    expect(isActor({ participantId: 'x', kind: 'robot', surface: 'ui', verified: true })).toBe(false);
    expect(isActor(null)).toBe(false);
  });

  it('the shared actors are frozen', () => {
    expect(Object.isFrozen(SYSTEM_ACTOR)).toBe(true);
    expect(Object.isFrozen(LOCAL_OWNER_ACTOR)).toBe(true);
  });
});
