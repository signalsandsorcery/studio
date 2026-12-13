/**
 * Actor — WHO performed an intent (chat-to-DAW M0, S-387; design D invariant 2).
 *
 * A structured Actor replaces the string `Provenance` at the `ToolRegistry.execute()` chokepoint. Every intent in the
 * intent log and every domain event carries one. `Provenance` survives as a derived view, `legacyProvenance(actor)`,
 * so the UIOrchestrator gating, the approval gate and today's tests keep their exact behaviour.
 *
 * M0 rule (D-185 compat mode): a door token VERIFIES who is calling; it never changes gating. The legacy provenance
 * of an HTTP call is derived from its headers exactly as before S-387, whether or not it carried a token.
 */
import type { Provenance } from './domain-events';

/** Who is acting: a person, an agent (model-driven), or the app itself. */
export type ActorKind = 'human' | 'agent' | 'system';

/**
 * The door the intent came through.
 * - `ui`: the app's own renderer (IPC).
 * - `cli`: a caller that declared itself the CLI (`X-Provenance: cli` or a `sas-cli` User-Agent).
 * - `http`: any other caller of the HTTP door (:7655).
 * - `mcp`: the native MCP server (:19100).
 * - `plugin`: a panel plugin through `PluginHost.executeAppTool`.
 * - `internal`: main-process code (timers, plan steps, legacy callers that passed only a provenance string).
 */
export type ActorSurface = 'ui' | 'cli' | 'http' | 'mcp' | 'plugin' | 'internal';

export interface Actor {
  /** Stable id of the participant (`local:owner`, `door:<tokenId>`, `plugin:<pluginId>`, `anonymous:http`, …). */
  participantId: string;
  kind: ActorKind;
  surface: ActorSurface;
  /** The run this intent belongs to (S-392 binds runs; until then an unvalidated caller hint). */
  runId?: string;
  /** Participant this actor acts for (a delegate agent acting for a human). */
  onBehalfOf?: string;
  /**
   * True when the identity is proven: a door token matched, or the call came from in-process code
   * (the renderer's IPC, a plugin, the app). False in compat mode for tokenless or unrecognised-token HTTP calls.
   */
  verified: boolean;
}

export const SYSTEM_ACTOR: Actor = Object.freeze({
  participantId: 'system',
  kind: 'system',
  surface: 'internal',
  verified: true,
});

/** The local owner at the app's own UI (every IPC-driven mutation in M0). */
export const LOCAL_OWNER_ACTOR: Actor = Object.freeze({
  participantId: 'local:owner',
  kind: 'human',
  surface: 'ui',
  verified: true,
});

/**
 * The derived legacy view. Exact inverse of {@link actorFromProvenance} and of the HTTP mapping in
 * {@link actorForHttpRequest}: `system` kind → 'system'; the `cli` surface → 'cli'; a human elsewhere → 'user';
 * an agent elsewhere → 'agent'.
 */
export function legacyProvenance(actor: Actor): Provenance {
  if (actor.kind === 'system') return 'system';
  if (actor.surface === 'cli') return 'cli';
  return actor.kind === 'human' ? 'user' : 'agent';
}

/**
 * Lift a legacy provenance string (a caller that predates S-387) into an Actor. `legacyProvenance` of the result is
 * the input, always.
 */
export function actorFromProvenance(provenance: Provenance): Actor {
  switch (provenance) {
    case 'user':
      return LOCAL_OWNER_ACTOR;
    case 'cli':
      return { participantId: 'anonymous:cli', kind: 'agent', surface: 'cli', verified: false };
    case 'agent':
      return { participantId: 'anonymous:agent', kind: 'agent', surface: 'internal', verified: false };
    case 'system':
    default:
      return SYSTEM_ACTOR;
  }
}

/** The request facts the HTTP door derives an Actor from (header values as received; absent = undefined). */
export interface HttpActorFacts {
  /** `X-Provenance` header. */
  provenanceHeader?: string;
  /** `User-Agent` header. */
  userAgent?: string;
  /** The verified door participant when a known token was presented; undefined in compat mode. */
  tokenParticipantId?: string;
  /** `X-SAS-Run-Id` header (unvalidated until S-392's /runs). */
  runId?: string;
  /** `X-SAS-On-Behalf-Of` header. */
  onBehalfOf?: string;
}

/**
 * The HTTP door's Actor. Its legacy provenance is byte-for-byte what `SASApiServer.resolveProvenance` returned before
 * S-387: `X-Provenance` agent|cli|system wins; a `sas-cli` User-Agent → 'cli'; anything else → 'agent'. The token only
 * sets `participantId` and `verified`.
 */
export function actorForHttpRequest(facts: HttpActorFacts): Actor {
  const header = String(facts.provenanceHeader ?? '').toLowerCase();
  const ua = String(facts.userAgent ?? '').toLowerCase();
  let kind: ActorKind = 'agent';
  let surface: ActorSurface = 'http';
  if (header === 'system') kind = 'system';
  else if (header === 'cli') surface = 'cli';
  else if (header !== 'agent' && ua.includes('sas-cli')) surface = 'cli';
  const verified = facts.tokenParticipantId !== undefined;
  const actor: Actor = {
    participantId: facts.tokenParticipantId ?? (surface === 'cli' ? 'anonymous:cli' : 'anonymous:http'),
    kind,
    surface,
    verified,
  };
  if (facts.runId) actor.runId = facts.runId;
  if (facts.onBehalfOf) actor.onBehalfOf = facts.onBehalfOf;
  return actor;
}

export function isActor(value: unknown): value is Actor {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.participantId === 'string' &&
    (v.kind === 'human' || v.kind === 'agent' || v.kind === 'system') &&
    typeof v.surface === 'string' &&
    typeof v.verified === 'boolean'
  );
}
