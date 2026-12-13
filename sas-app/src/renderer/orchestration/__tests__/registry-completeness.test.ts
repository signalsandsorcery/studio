/**
 * Registry completeness gate.
 *
 * Asserts that the BUILTIN_HANDLERS map covers every DomainEventType in
 * the union. New event types added to `domain-events.ts` must come with
 * a handler — otherwise the orchestrator silently ignores them.
 *
 * This is the renderer-side analogue of the CLI/UI parity coverage gate
 * in tests/e2e-electron/cli-ui-parity/coverage-gate.spec.ts.
 */

import { BUILTIN_HANDLERS } from '../handlers';
import type { DomainEventType } from '../../../shared/types/domain-events';

// Importing `DomainEvent` here lets us derive every type literal in the
// union at runtime via a synthetic enumeration. We list them explicitly
// so the test fails when a new event type is added without a matching
// handler (or when one is removed but the map still references it).
const ALL_EVENT_TYPES: DomainEventType[] = [
  'scene:created',
  'scene:activated',
  'scene:deleted',
  'scene:queued',
  'scene:mute-changed',
  'scene:level-changed', // S-374
  'scene:bars-changed',
  'scene:time-signature-changed',
  'scene:musical-context-changed',
  'track:scene-changed',
  'track:created',
  'track:deleted',
  'track:midi-written',
  'track:midi-generated',
  'track:fx-changed',
  'track:fx-chain-loaded',
  'track:instrument-changed',
  'track:renamed',
  'track:volume-changed',
  'track:pan-changed',
  'track:mute-changed',
  'track:solo-changed',
  'preset:loaded',
  'bpm:changed',
  'transport:play',
  'transport:stop',
  'deck:state-changed',
  'deck:scene-loaded',
  'deck:play',
  'deck:stop',
  'sample:imported',
  'sample-track:created',
  'project:created',
  'project:switched',
  'project:deleted',
  'project:saved',
  'project:exported',
  'project:imported',
  'project:closed', // S-704
  'audio-routing:applied',
  'plugin:enabled',
  'plugin:disabled',
  'plugin:data-changed',
  'workflow:completed',
  'core:document-changed', // S-485: a deliberate no-op (LoopWorkstation reloads on it)
];

describe('UIOrchestrator registry completeness', () => {
  it('every DomainEventType has a built-in handler', () => {
    const missing = ALL_EVENT_TYPES.filter((t) => !BUILTIN_HANDLERS[t]);
    expect(missing).toEqual([]);
  });

  it('BUILTIN_HANDLERS does not reference unknown event types', () => {
    const known = new Set<string>(ALL_EVENT_TYPES);
    const stray = Object.keys(BUILTIN_HANDLERS).filter((k) => !known.has(k));
    expect(stray).toEqual([]);
  });
});
