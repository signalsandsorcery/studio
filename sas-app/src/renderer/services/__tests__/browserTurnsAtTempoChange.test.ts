/** Alternatives take one turn per loop, also when the tempo changes right beside the start of a loop. */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import * as control from '../browserGrimoireControl';
import { BrowserAudioEngine } from '../browserAudioEngine';

interface Anchor { frame: number; beat: number; bpm: number }
interface Turn { open: boolean; later: Array<{ at: number; open: boolean }> }
interface Inside {
  ctx: { currentTime: number; sampleRate: number };
  mixer: { setTurns(id: string, turn: Turn): void };
  tracks: Map<string, unknown>;
  playing: boolean; bpm: number; sceneBars: number; beatsPerBar: number;
  anchor: Anchor; previousAnchor?: Anchor;
  planTurns(stale: boolean): void;
}

const RATE = 48000;

/** One bar of 4/4 at 120 bpm is a loop of two seconds. */
function playing() {
  jest.spyOn(control, 'usesGrimoire').mockReturnValue(true);
  const engine = new BrowserAudioEngine() as unknown as Inside;
  const alt = (altOrder: number) => ({ altGroupId: 'g', altOrder, solo: false, volume: 1, pan: 0, muted: false });
  const gates = new Map<string, Turn>();
  engine.ctx = { currentTime: 0, sampleRate: RATE };
  engine.mixer.setTurns = (id, turn) => { gates.set(id, turn); };
  engine.tracks = new Map([['a', alt(0)], ['b', alt(1)], ['c', alt(2)]]);
  Object.assign(engine, { playing: true, bpm: 120, sceneBars: 1, beatsPerBar: 4, anchor: { frame: 0, beat: 0, bpm: 120 } });
  return {
    gates,
    heardAt(seconds: number) {
      engine.ctx.currentTime = seconds;
      engine.planTurns(true);
      return [...gates].filter(([, turn]) => turn.open).map(([id]) => id).join();
    },
    /** As the engine does it: the new tempo starts 30 ms ahead. */
    setTempo(bpm: number) {
      const frame = (engine.ctx.currentTime + 0.03) * RATE;
      engine.previousAnchor = engine.anchor;
      engine.anchor = { frame, beat: frame / RATE * 2, bpm };
      engine.bpm = bpm;
    },
  };
}

afterEach(() => { jest.restoreAllMocks(); });

describe('a tempo change beside the start of a loop', () => {
  it('just after it takes no extra turn', () => {
    const song = playing();
    expect(song.heardAt(1.9)).toBe('a');
    expect(song.heardAt(2.004)).toBe('b');
    song.setTempo(180);
    expect([2.005, 2.02, 2.06, 2.5].map(song.heardAt)).toEqual(['b', 'b', 'b', 'b']);
    // The rest of the loop, 3.932 beats, at 180 bpm.
    expect(song.gates.get('c')!.later[0]).toEqual({ at: expect.closeTo(2.034 + 3.932 / 3, 6), open: true });
  });

  it('just before it leaves the turn where the loop starts, at the tempo that still plays', () => {
    const song = playing();
    expect(song.heardAt(1.98)).toBe('a');
    song.setTempo(60);
    expect(song.heardAt(1.985)).toBe('a');
    expect(song.gates.get('b')!.later[0]).toEqual({ at: expect.closeTo(2, 6), open: true });
    expect([2.002, 2.05].map(song.heardAt)).toEqual(['b', 'b']);
  });
});
