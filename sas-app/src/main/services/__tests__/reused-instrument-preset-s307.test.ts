/**
 * S-307 — the project loader never pushes a track's DB preset into an instrument it does not belong to.
 *
 * A REUSED track (restored from the .sasproj) keeps the instrument its rack carries (the 08-31
 * duplicate-instrument guard). Before S-307 the loader then applied the DB `preset_state` to that
 * instrument whatever it was: a track whose DB still records the default Surge XT (instrument_plugin_id
 * NULL) but whose rack carries a swap the DB never got — Serum — had the generator's Surge ValueTree
 * pushed into its Serum on every reopen. Now the blob is applied only when the rack's instrument is the
 * one the DB records; otherwise the instrument keeps its .sasproj state and the mismatch is logged.
 */

import { DEFAULT_INSTRUMENT_ID, dbPresetFitsReusedInstrument } from '../rack-instrument-guard';
import { BUILTIN_INSTRUMENT_IDS } from '../plugin-registry';

const SERUM = 'VST3-Serum-c32f6b61-aaff6c8e';

describe('dbPresetFitsReusedInstrument', () => {
  it('DB default (NULL) + the rack carries the bundled Surge XT → apply', () => {
    expect(dbPresetFitsReusedInstrument({ identifier: DEFAULT_INSTRUMENT_ID }, null)).toBe(true);
    expect(dbPresetFitsReusedInstrument({ identifier: DEFAULT_INSTRUMENT_ID }, undefined)).toBe(true);
  });

  it('DB default (NULL) + the rack carries Serum (a swap the DB never recorded) → do NOT apply', () => {
    expect(dbPresetFitsReusedInstrument({ identifier: SERUM }, null)).toBe(false);
  });

  it('DB records Serum: the rack must carry Serum', () => {
    expect(dbPresetFitsReusedInstrument({ identifier: SERUM }, SERUM)).toBe(true);
    expect(dbPresetFitsReusedInstrument({ identifier: DEFAULT_INSTRUMENT_ID }, SERUM)).toBe(false);
  });

  it('an engine that reports no identifier cannot be checked: apply, as before', () => {
    expect(dbPresetFitsReusedInstrument({}, null)).toBe(true);
    expect(dbPresetFitsReusedInstrument({ identifier: '' }, SERUM)).toBe(true);
  });

  it('the default it compares against is the bundled Surge XT the registry ships', () => {
    expect(BUILTIN_INSTRUMENT_IDS.has(DEFAULT_INSTRUMENT_ID)).toBe(true);
  });
});
