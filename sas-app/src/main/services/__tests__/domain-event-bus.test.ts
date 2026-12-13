import { DomainEventBus } from '../domain-event-bus';
import { makeDomainEvent, type DomainEvent } from '../../../shared/types/domain-events';

// S-387: the bus delivers each event with its stream seq and an actor (lifted from provenance when unset).
const delivered = (e: DomainEvent): Record<string, unknown> => ({ ...e, seq: expect.any(Number), actor: expect.anything() });

describe('DomainEventBus', () => {
  let bus: DomainEventBus;

  beforeEach(() => {
    bus = DomainEventBus.getInstance();
    bus.clear();
  });

  afterEach(() => {
    bus.clear();
  });

  it('is a singleton', () => {
    expect(DomainEventBus.getInstance()).toBe(bus);
  });

  it('delivers events to any-listeners', () => {
    const received: DomainEvent[] = [];
    bus.subscribeAll((event) => received.push(event));

    const event = makeDomainEvent('scene:created', { sceneId: 's1', name: 'Verse' });
    bus.emit(event);

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(delivered(event));
  });

  it('delivers events to type-filtered listeners only when type matches', () => {
    const trackEvents: DomainEvent[] = [];
    const sceneEvents: DomainEvent[] = [];

    bus.subscribe('track:created', (event) => trackEvents.push(event));
    bus.subscribe('scene:created', (event) => sceneEvents.push(event));

    bus.emit(
      makeDomainEvent('scene:created', { sceneId: 's1', name: 'Verse' })
    );
    bus.emit(
      makeDomainEvent('track:created', {
        sceneId: 's1',
        trackId: 't1',
        displayName: 'Bass',
        kind: 'synth',
      })
    );

    expect(trackEvents).toHaveLength(1);
    expect(sceneEvents).toHaveLength(1);
    expect(trackEvents[0].type).toBe('track:created');
    expect(sceneEvents[0].type).toBe('scene:created');
  });

  it('emitAll relays a batch of events in order', () => {
    const received: DomainEvent[] = [];
    bus.subscribeAll((event) => received.push(event));

    const events: DomainEvent[] = [
      makeDomainEvent('scene:created', { sceneId: 's1', name: 'Verse' }),
      makeDomainEvent('track:created', {
        sceneId: 's1',
        trackId: 't1',
        displayName: 'Bass',
        kind: 'synth',
      }),
      makeDomainEvent('track:midi-written', { trackId: 't1', noteCount: 16 }),
    ];
    bus.emitAll(events);

    expect(received).toEqual(events.map(delivered));
  });

  it('unsubscribe removes the listener', () => {
    const received: DomainEvent[] = [];
    const unsub = bus.subscribeAll((event) => received.push(event));

    bus.emit(makeDomainEvent('scene:created', { sceneId: 's1', name: 'A' }));
    unsub();
    bus.emit(makeDomainEvent('scene:created', { sceneId: 's2', name: 'B' }));

    expect(received).toHaveLength(1);
  });

  it('a throwing any-listener does not block other listeners', () => {
    const received: DomainEvent[] = [];
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    bus.subscribeAll(() => {
      throw new Error('boom');
    });
    bus.subscribeAll((event) => received.push(event));

    bus.emit(makeDomainEvent('scene:created', { sceneId: 's1', name: 'V' }));

    expect(received).toHaveLength(1);
    errorSpy.mockRestore();
  });

  it('a throwing typed listener does not block any-listeners', () => {
    const received: DomainEvent[] = [];
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    bus.subscribe('scene:created', () => {
      throw new Error('boom');
    });
    bus.subscribeAll((event) => received.push(event));

    bus.emit(makeDomainEvent('scene:created', { sceneId: 's1', name: 'V' }));

    expect(received).toHaveLength(1);
    errorSpy.mockRestore();
  });

  it('getListenerCounts reflects current subscriptions', () => {
    bus.subscribeAll(() => {});
    bus.subscribeAll(() => {});
    bus.subscribe('scene:created', () => {});
    bus.subscribe('track:created', () => {});

    const counts = bus.getListenerCounts();
    expect(counts.any).toBe(2);
    expect(counts.typed['scene:created']).toBe(1);
    expect(counts.typed['track:created']).toBe(1);
  });
});
