import {
  applyPersistedPluginState,
  parsePresetState,
  type PersistedPresetState,
} from '../apply-plugin-state';

/**
 * A structural stand-in for the engine — just the two state setters the helper
 * touches. Returns whatever BridgeResult-shaped value the test supplies.
 */
function makeEngine(result: { ok: boolean; error?: string } = { ok: true }) {
  return {
    setPluginState: jest.fn().mockResolvedValue(result),
    setRawPluginState: jest.fn().mockResolvedValue(result),
  };
}

describe('parsePresetState', () => {
  it('returns null for empty input', () => {
    expect(parsePresetState(null)).toBeNull();
    expect(parsePresetState(undefined)).toBeNull();
    expect(parsePresetState('')).toBeNull();
  });

  it('passes through an already-parsed object unchanged', () => {
    const obj: PersistedPresetState = { pluginState: 'abc', stateType: 'raw' };
    expect(parsePresetState(obj)).toBe(obj);
  });

  it('parses a JSON wrapper string', () => {
    expect(parsePresetState('{"pluginState":"abc","stateType":"raw"}')).toEqual({
      pluginState: 'abc',
      stateType: 'raw',
    });
  });

  it('wraps a legacy bare-base64 (non-JSON) string as { pluginState }', () => {
    // base64 of arbitrary bytes is not valid JSON → treated as the raw blob.
    expect(parsePresetState('not-json-base64==')).toEqual({
      pluginState: 'not-json-base64==',
    });
  });
});

describe('applyPersistedPluginState', () => {
  it('routes a raw VST3 patch (Diva/Serum) to setRawPluginState with the inner blob', async () => {
    const engine = makeEngine();
    const res = await applyPersistedPluginState(engine, 'track-1', 0, {
      pluginState: 'DIVA_BLOB',
      stateType: 'raw',
    });
    expect(engine.setRawPluginState).toHaveBeenCalledWith('track-1', 0, 'DIVA_BLOB');
    expect(engine.setPluginState).not.toHaveBeenCalled();
    expect(res).toEqual({ applied: true, ok: true, raw: true, error: undefined });
  });

  it('routes a valuetree patch (Surge XT) to setPluginState', async () => {
    const engine = makeEngine();
    const res = await applyPersistedPluginState(engine, 'track-1', 2, {
      pluginState: 'SURGE_XML',
      stateType: 'valuetree',
    });
    expect(engine.setPluginState).toHaveBeenCalledWith('track-1', 2, 'SURGE_XML');
    expect(engine.setRawPluginState).not.toHaveBeenCalled();
    expect(res.raw).toBe(false);
    expect(res.applied).toBe(true);
  });

  it('defaults absent stateType to setPluginState (legacy Surge rows)', async () => {
    const engine = makeEngine();
    await applyPersistedPluginState(engine, 't', 0, { pluginState: 'XML' });
    expect(engine.setPluginState).toHaveBeenCalledWith('t', 0, 'XML');
    expect(engine.setRawPluginState).not.toHaveBeenCalled();
  });

  it('extracts the inner blob from a JSON wrapper string (never sends the wrapper)', async () => {
    const engine = makeEngine();
    const wrapper = JSON.stringify({ pluginState: 'RAW64', stateType: 'raw', version: 1 });
    await applyPersistedPluginState(engine, 't', 0, wrapper);
    expect(engine.setRawPluginState).toHaveBeenCalledWith('t', 0, 'RAW64');
  });

  it('no-ops on empty / missing pluginState without touching the engine', async () => {
    const engine = makeEngine();
    const a = await applyPersistedPluginState(engine, 't', 0, null);
    const b = await applyPersistedPluginState(engine, 't', 0, { stateType: 'raw' });
    expect(a).toEqual({ applied: false, ok: true, raw: false });
    expect(b.applied).toBe(false);
    expect(engine.setPluginState).not.toHaveBeenCalled();
    expect(engine.setRawPluginState).not.toHaveBeenCalled();
  });

  it('propagates an engine failure as ok:false with the error message', async () => {
    const engine = makeEngine({ ok: false, error: 'engine boom' });
    const res = await applyPersistedPluginState(engine, 't', 0, {
      pluginState: 'X',
      stateType: 'raw',
    });
    expect(res).toEqual({ applied: true, ok: false, raw: true, error: 'engine boom' });
  });
});
