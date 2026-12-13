/**
 * The arrangement pane's busy indicator (S-115): folded from prep-progress
 * events and the build progress — idle, preparing n/m (stems / edges /
 * effects), building n/m, "plays when ready" while Play waits, gone when done.
 */
import { busyIndicator, foldPrepEvent, type PrepProgress } from '../arrangement-busy';
import type { ArrangementPrepProgressEvent } from '../../../../shared/types/arrangement-editor.types';

const fold = (events: ArrangementPrepProgressEvent[]): PrepProgress | null =>
  events.reduce<PrepProgress | null>((p, e) => foldPrepEvent(p, e), null);
const idle = { prep: null, build: null, rendering: false, starting: false };

describe('foldPrepEvent', () => {
  it('stems count up by layer; edges and effects follow; done clears', () => {
    const plan: ArrangementPrepProgressEvent = { type: 'plan', total: 5, alreadyFresh: 2, toRender: 3 };
    expect(fold([plan])).toEqual({ phase: 'stems', done: 0, total: 3 });
    const started = fold([plan, { type: 'track-start', index: 2, total: 3, sceneId: 's', trackId: 't', name: 'Kick' }]);
    expect(started).toEqual({ phase: 'stems', done: 1, total: 3 });
    expect(foldPrepEvent(started, { type: 'track-failed', index: 2, total: 3, sceneId: 's', trackId: 't', reason: 'silent', message: 'x' })).toEqual({ phase: 'stems', done: 2, total: 3 });
    expect(foldPrepEvent(started, { type: 'edge-progress', done: 1, total: 4, failed: 0 })).toEqual({ phase: 'edges', done: 1, total: 4 });
    expect(foldPrepEvent(started, { type: 'treatment-progress', done: 0, total: 2, failed: 0 })).toEqual({ phase: 'treatments', done: 0, total: 2 });
    expect(foldPrepEvent(started, { type: 'done', rendered: 3, failed: 0, cancelled: true })).toBeNull();
  });

  it('a plan with nothing to render keeps whatever was showing', () => {
    expect(fold([{ type: 'plan', total: 2, alreadyFresh: 2, toRender: 0 }])).toBeNull();
  });
});

describe('busyIndicator', () => {
  it('idle: nothing to show', () => {
    expect(busyIndicator(idle)).toBeNull();
    expect(busyIndicator({ ...idle, build: { done: 3, total: 3 } })).toBeNull(); // a finished build
  });

  it('preparing n/m, per phase', () => {
    expect(busyIndicator({ ...idle, prep: { phase: 'stems', done: 3, total: 12 } })).toEqual({ text: 'Preparing 3/12…', done: 3, total: 12 });
    expect(busyIndicator({ ...idle, prep: { phase: 'edges', done: 1, total: 4 } })?.text).toBe('Preparing edges 1/4…');
    expect(busyIndicator({ ...idle, prep: { phase: 'treatments', done: 0, total: 2 } })?.text).toBe('Preparing effects 0/2…');
    expect(busyIndicator({ ...idle, rendering: true })).toEqual({ text: 'Preparing…' }); // before the first event
  });

  it('building the bus FX', () => {
    expect(busyIndicator({ ...idle, build: { done: 2, total: 5 } })).toEqual({ text: 'Building 2/5…', done: 2, total: 5 });
  });

  it('Play waiting: it plays when ready (or just "Starting…")', () => {
    expect(busyIndicator({ ...idle, starting: true, prep: { phase: 'stems', done: 1, total: 2 } })?.text).toBe('Preparing 1/2… plays when ready');
    expect(busyIndicator({ ...idle, starting: true, build: { done: 0, total: 3 } })?.text).toBe('Building 0/3… plays when ready');
    expect(busyIndicator({ ...idle, starting: true })).toEqual({ text: 'Starting…' });
  });
});
