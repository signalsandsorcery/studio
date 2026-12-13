import { engineLoadCoordinator } from '../engine-load-coordinator';

describe('engineLoadCoordinator', () => {
  afterEach(() => {
    engineLoadCoordinator._resetForTests();
  });

  it('resolves waitAll immediately when nothing is in-flight', async () => {
    await expect(engineLoadCoordinator.waitAll({ timeoutMs: 50 })).resolves.toBe(true);
  });

  it('blocks waitAll until the matching load completes', async () => {
    const tok = engineLoadCoordinator.beginLoad('synth');
    let settled = false;
    const p = engineLoadCoordinator.waitAll({ timeoutMs: 1000 }).then((ok) => {
      settled = true;
      return ok;
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);

    engineLoadCoordinator.endLoad(tok);
    await expect(p).resolves.toBe(true);
  });

  it('filters by type', async () => {
    const synth = engineLoadCoordinator.beginLoad('synth');
    engineLoadCoordinator.beginLoad('audio');

    // Synth-only wait completes when we end the synth load — the audio one
    // is still pending but we filtered it out.
    const waitSynthOnly = engineLoadCoordinator.waitAll({
      types: ['synth'],
      timeoutMs: 500,
    });
    engineLoadCoordinator.endLoad(synth);
    await expect(waitSynthOnly).resolves.toBe(true);
    expect(engineLoadCoordinator.inFlightCount('audio')).toBe(1);
  });

  it('returns false on timeout', async () => {
    engineLoadCoordinator.beginLoad('sample');
    await expect(engineLoadCoordinator.waitAll({ timeoutMs: 20 })).resolves.toBe(false);
  });

  it('tolerates double endLoad', () => {
    const tok = engineLoadCoordinator.beginLoad('transition');
    engineLoadCoordinator.endLoad(tok);
    engineLoadCoordinator.endLoad(tok);
    expect(engineLoadCoordinator.inFlightCount()).toBe(0);
  });
});
