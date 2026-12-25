import { LOSS_FOLLOWS_WITHIN_MS, OutputLossFollow, SETTLED_MS, TRY_AFTER_MS, type OutputLossFollowDeps } from '../output-loss-follow';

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
    playing: async () => false,
    defaultName: async () => 'Speakers',
    switched: jest.fn(),
    toast: (t) => void toasts.push(t.message ?? ''),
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
    expect(w.toasts).toEqual(['The output is now Speakers.']);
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

describe('an engine that does not tell of unplugged headphones', () => {
  it('leaves everything as it was: nothing is asked of it, nothing is shown, and a moved default is followed', async () => {
    const asked = { useSystemDefault: jest.fn(), follows: jest.fn(async () => true) };
    const w = world({ ...asked, playing: async () => true } as unknown as Partial<OutputLossFollowDeps>);
    const follow = jest.fn();
    await new OutputLossFollow(w.d).onDefaultChanged(follow);
    expect(follow).toHaveBeenCalledTimes(1);
    expect(asked.useSystemDefault).not.toHaveBeenCalled();
    expect(asked.follows).not.toHaveBeenCalled();
    expect(w.toasts).toEqual([]);
  });
});

describe('a device taken away while something plays', () => {
  const held = (over: Partial<OutputLossFollowDeps> = {}) => {
    const told: Array<Parameters<OutputLossFollowDeps['toast']>[0]> = [];
    const w = world({ playing: async () => true, toast: (t) => void told.push(t), ...over });
    return { w, told, f: new OutputLossFollow(w.d) };
  };

  it.each([
    ['headphones that share the device of the speaker', 'headphonesUnplugged', 'Play on the speaker'],
    ['a USB or Bluetooth device', 'notAlive', 'Play on Speakers'],
  ])('stays silent, with one button that says where it goes on: %s', async (_what, reason, label) => {
    const { w, told, f } = held();
    expect(await f.onLost(reason)).toBe(false);
    expect(w.d.useSystemDefault).not.toHaveBeenCalled();
    expect(told).toEqual([expect.objectContaining({ type: 'warning', duration: 0, action: { label, id: 'use-system-output' } })]);
  });

  it('does not follow the default that the system moves meanwhile, whichever is told first', async () => {
    const after = held();
    await after.f.onLost('notAlive');
    const follow = jest.fn();
    await after.f.onDefaultChanged(follow);
    expect(follow).not.toHaveBeenCalled();
    expect(after.told).toHaveLength(2);

    // The move comes first, the loss while it waits.
    const before: ReturnType<typeof held> = held({ wait: async (ms) => { if (ms === LOSS_FOLLOWS_WITHIN_MS) void before.f.onLost('notAlive'); } });
    await before.f.onDefaultChanged(follow);
    expect(follow).not.toHaveBeenCalled();
  });

  it('follows a default that the user moved, and again once the user has chosen after a loss', async () => {
    const { told, f } = held();
    const follow = jest.fn();
    await f.onDefaultChanged(follow);
    expect(follow).toHaveBeenCalledTimes(1);
    await f.onLost('notAlive');
    f.chosen('Speakers');
    expect(told.at(-1)).toMatchObject({ type: 'info', message: 'The output is now Speakers.', key: told[0].key });
    await f.onDefaultChanged(follow);
    expect(follow).toHaveBeenCalledTimes(2);
  });

  it('says nothing more when the user chose before the notice came', async () => {
    const { told, f } = held({ wait: async () => f.chosen() });
    await f.onLost('headphonesUnplugged');
    expect(told.map((t) => t.title)).toEqual(['Sound is back']);
  });

  it('goes on by itself when nothing played, and when another program only changed the device', async () => {
    const quiet = held({ playing: async () => false });
    expect(await quiet.f.onLost('notAlive')).toBe(true);
    const changed = held();
    expect(await changed.f.onLost('changed')).toBe(true);
  });

  it('leaves an output picked by name to its own notice', async () => {
    const { w, told, f } = held({ follows: async () => false });
    expect(await f.onLost('headphonesUnplugged')).toBe(false);
    expect(w.d.useSystemDefault).not.toHaveBeenCalled();
    expect(told).toEqual([]);
  });
});
