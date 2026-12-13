/**
 * S-262b — RENDER_SANDBOX_SILENCED against the engine's EXACT shapes (sas-audio-engine 83a6088a):
 *   - `RenderSilence.h` toJson: one entry per plugin, `{ <idField>: id, plugin, instanceId, blocks, silenced,
 *     fraction, reasons: { detached, breaker, timeout, childGone, bridge } (COUNTS), respawns, trackSilenced }`,
 *     idField "trackId" for scene renders, "busKey" / "trackKey" for arrangement jobs (+ "output");
 *   - `SceneRenderer.h` RenderResult::toJson (the scene reply) and `message()` (its errorMessage).
 * The bridge pass must never throw (a malformed detail is logged raw, the reply passes through).
 */
import {
  annotateSandboxSilencedRender,
  sandboxSilencedDetail,
  sandboxSilencedWhereMessage,
  silencedReasons,
  type SandboxSilencedEntry,
  type SandboxSilencedFields,
} from '../render-sandbox-silenced';

/** scene.renderOnly refused: the engine's reply, field for field. */
const SCENE_REFUSAL = {
  cancelled: false,
  errorCode: 'RENDER_SANDBOX_SILENCED',
  cut: null,
  tailPath: '',
  passes: null,
  success: false,
  outputPath: '',
  errorMessage: 'The plugin sandbox silenced track 3500 (Kontakt 8): 12 of 250 blocks - retry the render',
  durationSeconds: 0,
  fileSizeBytes: 0,
  peakDb: -100,
  rmsDb: -100,
  clippedSamplesBefore: 0,
  peakLimitApplied: false,
  appliedTrimDb: 0,
  missingSourceFiles: [],
  sandboxSilenced: [
    {
      trackId: '3500',
      plugin: 'Kontakt 8',
      instanceId: 7,
      blocks: 250,
      silenced: 12,
      fraction: 0.048,
      reasons: { detached: 0, breaker: 12, timeout: 3, childGone: 0, bridge: 0 },
      respawns: 0,
      trackSilenced: true,
    },
  ],
};

/** A clean render that silenced a block or two: kept, the detail logged. */
const SCENE_KEPT = {
  ...SCENE_REFUSAL,
  success: true,
  errorCode: '',
  errorMessage: '',
  outputPath: '/cache/3398.wav',
  peakDb: -6.2,
  sandboxSilenced: [{ ...SCENE_REFUSAL.sandboxSilenced[0], silenced: 1, fraction: 0.004, reasons: { detached: 0, breaker: 1, timeout: 0, childGone: 0, bridge: 0 }, trackSilenced: false }],
};

/** An arrangement job's bus entry (busKey + output). */
const BUS_ENTRY: SandboxSilencedEntry = {
  busKey: 'sc_a|@signalsandsorcery/drum-generator',
  plugin: 'Raum',
  instanceId: 3,
  blocks: 200,
  silenced: 40,
  fraction: 0.2,
  reasons: { detached: 1, breaker: 0, timeout: 0, childGone: 1, bridge: 0 },
  respawns: 1,
  trackSilenced: true,
  output: 0,
};

let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

const ok = <T,>(data: T): { ok: true; data: T } => ({ ok: true, data });

describe('the engine shapes', () => {
  it('reasons are COUNTS per cause: the causes that occurred are listed (a list is accepted too)', () => {
    expect(silencedReasons(SCENE_REFUSAL.sandboxSilenced[0])).toEqual(['breaker', 'timeout']);
    expect(silencedReasons(BUS_ENTRY)).toEqual(['detached', 'childGone']);
    expect(silencedReasons({ reasons: ['breaker'] })).toEqual(['breaker']);
    expect(silencedReasons({})).toEqual([]);
  });

  it('the scene refusal: the plain sentence, retryable, the detail logged with its causes', () => {
    const r = annotateSandboxSilencedRender(ok(SCENE_REFUSAL as SandboxSilencedFields), 'scene.renderOnly 3398');
    expect(r.data).toMatchObject({ errorMessage: 'Kontakt 8 dropped out during the render; try again.', retryable: true });
    expect(String(warn.mock.calls[0][0])).toContain('render REFUSED (retryable): track 3500 Kontakt 8 (#7): 12/250 blocks (4.8%) breaker+timeout, 0 re-hosts');
  });

  it('a kept render (trackSilenced false, success): untouched, the detail logged', () => {
    const input = ok(SCENE_KEPT as SandboxSilencedFields);
    expect(annotateSandboxSilencedRender(input, 'scene.renderOnly 3398')).toBe(input);
    expect(String(warn.mock.calls[0][0])).toContain('below the refusal threshold — kept: track 3500 Kontakt 8 (#7): 1/250 blocks (0.4%) breaker');
  });

  it('an arrangement bus entry is named as a bus, with its output', () => {
    expect(sandboxSilencedDetail([BUS_ENTRY])).toBe(
      'bus sc_a|@signalsandsorcery/drum-generator Raum (#3): 40/200 blocks (20.0%) detached+childGone, 1 re-host [output 0]'
    );
  });
});

describe('never throws', () => {
  it.each([
    ['not an array', 'garbage'],
    ['entries of the wrong type', [null, 42, 'x']],
    ['reasons of the wrong type', [{ trackId: '1', plugin: 'P', reasons: 5 }]],
    ['no plugin name', [{ trackId: '1', reasons: { breaker: 2 } }]],
  ])('%s: the reply passes through (a refusal still gets a sentence)', (_l: string, detail: unknown) => {
    const refused = { success: false, errorCode: 'RENDER_SANDBOX_SILENCED', sandboxSilenced: detail } as unknown as SandboxSilencedFields;
    let out: ReturnType<typeof annotateSandboxSilencedRender<SandboxSilencedFields>> | undefined;
    expect(() => {
      out = annotateSandboxSilencedRender(ok(refused), 'x');
    }).not.toThrow();
    expect(out?.ok).toBe(true);
    expect((out?.data as SandboxSilencedFields).errorMessage).toMatch(/dropped out during the render; try again\.$/);
  });
});

describe('the sentence with where it happened (arrangement jobs)', () => {
  const nameOf = (e: SandboxSilencedEntry): string | null => (e.busKey ? 'the Drums bus' : e.trackKey ? 'Kick (Verse)' : null);

  it('"Raum on the Drums bus dropped out during the export; try again."', () => {
    expect(sandboxSilencedWhereMessage([BUS_ENTRY], 'export', nameOf)).toBe('Raum on the Drums bus dropped out during the export; try again.');
  });

  it('only the entries that failed the render are named; a lane by its label', () => {
    const lane: SandboxSilencedEntry = { trackKey: 'sc_a|t_kick', plugin: 'Kontakt 8', trackSilenced: true };
    const kept: SandboxSilencedEntry = { ...BUS_ENTRY, plugin: 'Valhalla', trackSilenced: false };
    expect(sandboxSilencedWhereMessage([kept, BUS_ENTRY, lane], 'export', nameOf)).toBe(
      'Raum on the Drums bus and Kontakt 8 on Kick (Verse) dropped out during the export; try again.'
    );
  });

  it('a namer that throws or knows nothing → the plugin alone', () => {
    expect(sandboxSilencedWhereMessage([BUS_ENTRY], 'export', () => {
      throw new Error('boom');
    })).toBe('Raum dropped out during the export; try again.');
    expect(sandboxSilencedWhereMessage([], 'export', nameOf)).toBe('A plugin dropped out during the export; try again.');
  });
});
