/**
 * S-387: the bus stamps every event with a stream seq and an actor, without mutating the caller's object.
 */
import { DomainEventBus } from '../domain-event-bus';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { EventStream } from '../event-stream';
import { LOCAL_OWNER_ACTOR, SYSTEM_ACTOR, type Actor } from '../../../shared/types/actor';
import type { DomainEvent } from '../../../shared/types/domain-events';

describe('DomainEventBus stamping (S-387)', () => {
  const bus = DomainEventBus.getInstance();
  let seen: DomainEvent[];
  let unsub: () => void;

  beforeEach(() => {
    EventStream.resetForTests({ streamId: 'test' });
    seen = [];
    unsub = bus.subscribeAll((e) => seen.push(e));
  });
  afterEach(() => unsub());

  it('stamps monotonic seqs and lifts provenance into an actor', () => {
    const raw = makeDomainEvent('scene:activated', { sceneId: 's1' }, { provenance: 'user' });
    bus.emit(raw);
    bus.emit(makeDomainEvent('scene:activated', { sceneId: 's2' }));
    expect(seen.map((e) => e.seq)).toEqual([1, 2]);
    expect(seen[0].actor).toBe(LOCAL_OWNER_ACTOR);
    expect(seen[1].actor).toBe(SYSTEM_ACTOR);
    expect(raw.seq).toBeUndefined();
    expect(raw.actor).toBeUndefined();
  });

  it('keeps an actor and seq that are already set', () => {
    const actor: Actor = { participantId: 'local:cli-door', kind: 'agent', surface: 'http', verified: true };
    const e = { ...makeDomainEvent('scene:activated', { sceneId: 's' }, { provenance: 'agent', actor }), seq: 42 };
    bus.emit(e);
    expect(seen[0]).toBe(e);
  });
});
