import { OutputLossFollow, SETTLED_MS, TRY_AFTER_MS, type OutputLossFollowDeps } from '../output-loss-follow';

/** An engine that lost its output: silent until it takes the default. */
function world(over: Partial<OutputLossFollowDeps> = {}): { d: OutputLossFollowDeps; clock: { t: number }; toasts: string[]; playsOn: () => string | null } {
  const clock = { t: 0 };
  const toasts: string[] = [];
  let playing: string | null = null;
  const d: OutputLossFollowDeps = {
    follows: async () => true,
    useSystemDefault: jest.fn(async () => {
      playing = 'Speakers';
      return { ok: true as const, data: { success: true, switched: true, deviceName: 'Speakers' } };
    }),
    switched: jest.fn(),
    toast: (t) => toasts.push(t.message),
    wait: async (ms) => {
      clock.t += ms;
    },
    now: () => clock.t,
    log: () => undefined,
    ...over,
  };
  return { d, clock, toasts, playsOn: () => playing };
}

describe('after the output was lost, a user who follows the system default hears the song go on', () => {
  it('asks for the default once the system had a moment, and says where the song goes on', async () => {
    const w = world();
    expect(await new OutputLossFollow(w.d).onLost()).toBe(true);
    expect(w.clock.t).toBe(TRY_AFTER_MS);
    expect(w.playsOn()).toBe('Speakers');
    expect(w.toasts).toEqual(['The song goes on at Speakers.']);
    expect(w.d.switched).toHaveBeenCalledTimes(1);
  });

  it('does nothing for an output picked by name (following off), nor when it was picked during the wait', async () => {
    const off = world({ follows: async () => false });
    expect(await new OutputLossFollow(off.d).onLost()).toBe(false);
    expect(off.d.useSystemDefault).not.toHaveBeenCalled();
    let follows = true;
    const picked = world({ follows: async () => follows, wait: async () => void (follows = false) });
    expect(await new OutputLossFollow(picked.d).onLost()).toBe(false);
    expect(picked.d.useSystemDefault).not.toHaveBeenCalled();
  });

  it('leaves a device that keeps dropping alone, and follows again after it held', async () => {
    const w = world();
    const f = new OutputLossFollow(w.d);
    await f.onLost();
    for (let i = 0; i < 5; i++) {
      w.clock.t += 5_000;
      expect(await f.onLost()).toBe(false);
    }
    expect(w.d.useSystemDefault).toHaveBeenCalledTimes(1);
    w.clock.t += SETTLED_MS;
    expect(await f.onLost()).toBe(true);
    expect(w.d.useSystemDefault).toHaveBeenCalledTimes(2);
  });

  it('is one try for two losses told at once', async () => {
    const w = world();
    const f = new OutputLossFollow(w.d);
    await Promise.all([f.onLost(), f.onLost()]);
    expect(w.d.useSystemDefault).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['while a take is recorded', { ok: false as const, error: 'The output device cannot be switched while a recording take runs' }],
    ['when no output is there', { ok: true as const, data: { success: false, error: 'no output device' } }],
  ])('stays silent and claims nothing when the engine refuses %s', async (_when, reply) => {
    const useSystemDefault = jest.fn(async () => reply as Awaited<ReturnType<OutputLossFollowDeps['useSystemDefault']>>);
    const w = world({ useSystemDefault });
    expect(await new OutputLossFollow(w.d).onLost()).toBe(false);
    expect(useSystemDefault).toHaveBeenCalledTimes(1);
    expect(w.toasts).toEqual([]);
  });

  it('says nothing when the window followed a moved default first', async () => {
    const w = world({ useSystemDefault: async () => ({ ok: true, data: { success: true, switched: false, deviceName: 'Speakers' } }) });
    expect(await new OutputLossFollow(w.d).onLost()).toBe(false);
    expect(w.toasts).toEqual([]);
  });
});
