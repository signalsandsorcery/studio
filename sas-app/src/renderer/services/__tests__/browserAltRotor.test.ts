/** Whose turn it is among alternatives, and the mixer's gate that makes the turn on the audio clock. */
import { describe, expect, it, jest } from '@jest/globals';
import { BrowserAltRotor, type AltTrackState, type LoopClock } from '../browserAltRotor';
import { BrowserMixer } from '../browserMixer';

const alt = (altOrder: number, more: Partial<AltTrackState> = {}): AltTrackState => ({ altGroupId: 'g', altOrder, solo: false, ...more });
const three = () => new Map<string, AltTrackState>([['a', alt(0)], ['b', alt(1)], ['c', alt(2)], ['free', { solo: false }]]);
const none = () => false;
/** Loops of two seconds from time 0, planned for `ahead` seconds. */
const at = (loop: number, ahead = 0): LoopClock => ({ loop, nextAt: (loop + 1) * 2, loopSeconds: 2, until: loop * 2 + ahead });
const open = (plan: ReturnType<BrowserAltRotor['plan']>) => [...plan.turns].filter(([, t]) => t.open).map(([id]) => id);

describe('the turns of a group', () => {
  it('one plays per loop, round and round, and a track in no group is left alone', () => {
    const rotor = new BrowserAltRotor();
    const heard = [0, 1, 2, 3].map(loop => open(rotor.plan(three(), none, at(loop))));
    expect(heard).toEqual([['a'], ['b'], ['c'], ['a']]);
    expect(rotor.plan(three(), none, at(3)).turns.has('free')).toBe(false);
  });

  it('plans the coming turns with their times', () => {
    const { turns } = new BrowserAltRotor().plan(three(), none, at(0, 5));
    expect(turns.get('a')).toEqual({ open: true, later: [{ at: 2, open: false }] });
    expect(turns.get('b')).toEqual({ open: false, later: [{ at: 2, open: true }, { at: 4, open: false }] });
    expect(turns.get('c')).toEqual({ open: false, later: [{ at: 4, open: true }] });
  });

  it('counts loops a late timer missed', () => {
    const rotor = new BrowserAltRotor();
    rotor.plan(three(), none, at(0));
    expect(open(rotor.plan(three(), none, at(2)))).toEqual(['c']);
  });

  it('tracks with the same place play together, and a muted one takes no turn', () => {
    const tracks = new Map([['a', alt(0)], ['a2', alt(0)], ['b', alt(1, { ownMuted: true })], ['c', alt(2)]]);
    const rotor = new BrowserAltRotor();
    expect(open(rotor.plan(tracks, none, at(0)))).toEqual(['a', 'a2', 'b']);
    // `b` is silent by its own Mute, which the gate leaves alone.
    expect(open(rotor.plan(tracks, none, at(1)))).toEqual(['b', 'c']);
  });

  it('muting one layer of the alternative that plays leaves its other layers playing', () => {
    const fills = (muted: boolean) => new Map([['a', alt(0)], ['kick', alt(1, { ownMuted: muted })], ['tom', alt(1)], ['c', alt(2)]]);
    const rotor = new BrowserAltRotor();
    rotor.plan(fills(false), none, at(0));
    expect(open(rotor.plan(fills(false), none, at(1)))).toEqual(['kick', 'tom']);
    // The gate leaves the muted layer to its own Mute.
    expect(open(rotor.plan(fills(true), none, at(1)))).toEqual(['kick', 'tom']);
    expect(open(rotor.plan(fills(true), none, at(2)))).toEqual(['kick', 'c']);
  });

  it('muting the whole alternative that plays leaves this loop silent; the one after it plays the next', () => {
    const tracks = (muted: string) => new Map(['a', 'b', 'c'].map((id, i): [string, AltTrackState] => [id, alt(i, { ownMuted: id === muted })]));
    // What is heard: the gate is open and the track is not muted.
    const heard = (rotor: BrowserAltRotor, muted: string, clock: LoopClock | null) => open(rotor.plan(tracks(muted), none, clock)).filter(id => id !== muted);
    for (const [first, muted, next] of [[0, 'a', 'b'], [1, 'b', 'c'], [2, 'c', 'a']] as const) {
      const rotor = new BrowserAltRotor();
      for (let loop = 0; loop <= first; loop += 1) rotor.plan(tracks(''), none, at(loop));
      expect(heard(rotor, muted, at(first))).toEqual([]);
      // The coming turn is already planned on the audio clock.
      expect(rotor.plan(tracks(muted), none, at(first, 3)).turns.get(next)).toEqual({ open: false, later: [{ at: (first + 1) * 2, open: true }] });
      expect(heard(rotor, muted, at(first + 1))).toEqual([next]);
    }
    // Stopped, nothing is cut short: Play begins with one that can be heard.
    const stopped = new BrowserAltRotor();
    stopped.plan(tracks(''), none, at(0));
    stopped.plan(tracks(''), none, null);
    expect(heard(stopped, 'a', null)).toEqual(['b']);
    expect(heard(stopped, 'a', at(0))).toEqual(['b']);
  });

  it('a pin holds the alternative; the turns go on after it', () => {
    const rotor = new BrowserAltRotor();
    rotor.plan(three(), none, at(0));
    const pinned = rotor.plan(three(), () => true, at(1, 9));
    expect(open(pinned)).toEqual(['a']);
    expect(pinned.turns.get('a')!.later).toEqual([]);
    expect(open(rotor.plan(three(), none, at(2)))).toEqual(['b']);
  });

  it('a solo holds every group, and a soloed alternative is heard out of turn', () => {
    const tracks = three();
    tracks.set('c', alt(2, { ownSolo: true, solo: true }));
    const rotor = new BrowserAltRotor();
    rotor.plan(tracks, none, at(0));
    expect(open(rotor.plan(tracks, none, at(1)))).toEqual(['a', 'c']);
  });

  it('Stop, a seek and another scene keep the turn', () => {
    const rotor = new BrowserAltRotor();
    rotor.plan(three(), none, at(0));
    rotor.plan(three(), none, at(1));
    expect(open(rotor.plan(three(), none, null))).toEqual(['b']);
    expect(open(rotor.plan(three(), none, at(7)))).toEqual(['b']);
    rotor.plan(new Map(), none, null);
    expect(open(rotor.plan(three(), none, at(0)))).toEqual(['b']);
  });

  it('says which rows changed, and opens a track that left its group', () => {
    const rotor = new BrowserAltRotor();
    expect(rotor.plan(three(), none, at(0)).changed).toEqual(['b', 'c']);
    expect(rotor.plan(three(), none, at(0)).changed).toEqual([]);
    expect(rotor.plan(three(), none, at(1)).changed).toEqual(['a', 'b']);
    const left = rotor.plan(new Map([['a', { solo: false }]]), none, at(1));
    expect(left.turns.get('a')).toEqual({ open: true, later: [] });
    expect(left.changed).toEqual(['a', 'c']);
    expect(rotor.plan(new Map([['a', { solo: false }]]), none, at(2)).turns.size).toBe(0);
  });
});

describe('the gate', () => {
  function fakeContext() {
    const gains: { events: [string, number, number][]; gain: AudioParam }[] = [];
    const ctx = {
      currentTime: 0, sampleRate: 48000,
      createGain: () => {
        const events: [string, number, number][] = [];
        const gain = {
          value: 1,
          cancelScheduledValues: (t: number) => { events.push(['cancel', 0, t]); },
          setValueAtTime: (v: number, t: number) => { events.push(['set', v, t]); },
          linearRampToValueAtTime: (v: number, t: number) => { events.push(['ramp', v, t]); },
        } as unknown as AudioParam;
        gains.push({ events, gain });
        return { gain, connect: jest.fn(), disconnect: jest.fn() };
      },
    } as unknown as AudioContext;
    return { ctx, gains };
  }

  it('is made only for a track in a group, and turns at the start of the loop', () => {
    const { ctx, gains } = fakeContext();
    const mixer = new BrowserMixer();
    mixer.attach(ctx, {} as AudioNode);
    mixer.trackInput('free', 'synth');
    const before = gains.length;
    mixer.trackInput('b', 'synth');
    expect(gains.length).toBe(before + 1);
    mixer.setTurns('b', { open: false, later: [{ at: 2, open: true }] });
    expect(gains.length).toBe(before + 2);
    const { events } = gains[gains.length - 1];
    expect(events[0]).toEqual(['set', 0, 0]);
    expect(events[1]).toEqual(['set', 0, expect.closeTo(1.997, 6)]);
    expect(events[2]).toEqual(['ramp', 1, 2]);
    // The same plan again touches nothing.
    mixer.setTurns('b', { open: false, later: [{ at: 2, open: true }] });
    expect(events).toHaveLength(3);
  });
});
