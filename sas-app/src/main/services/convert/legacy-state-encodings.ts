/**
 * S-550 stage A x S-538 (the core's legacy preset conversion, `sas_legacy_state::ENCODINGS`): which bytes a slot's
 * state blob holds, and the encoding word the core reads them by. The ONE place the words live (they may still move in
 * the core's review; convert-plan/1's `state.encoding` enum at the pinned e1ef92b lists the same five).
 *
 *   - `raw`: base64 text of the plugin's own state bytes (getStateInformation);
 *   - `valuetree`: base64 text of a ValueTree XML node;
 *   - the Edit state encoding: the `state` attribute text is passed through unchanged;
 *   - `vst3-vc2` / `au-classinfo`: state bytes of that container form.
 *
 * Two sources are classified here, each by v1's OWN rules (never a guess):
 *   - `tracks.preset_state` (apply-plugin-state.ts `parsePresetState` + `applyPersistedPluginState`): the JSON
 *     wrapper `{pluginState, stateType?, …}`; `stateType` 'raw' is the raw path, 'valuetree' or absent the ValueTree
 *     path; a value that is not JSON is a legacy bare-base64 state, which v1 restores as a ValueTree. The wrapper's
 *     `pluginState` text is what the blob carries, never the wrapper. Any other stateType, a wrapper with no state (an
 *     old preset choice, `{synth, eq, …}`, which v1 restores nothing from), or text that is not base64 is reported as
 *     not carried.
 *   - a freeze snapshot's `stateFormat` (freeze-chain-snapshot.ts): 'raw' (an external's raw read) or 'valuetree' (a
 *     built-in's); 'none' is no state; anything else is not carried.
 *
 * Pure. The source row is only read (D-441, D-452).
 */

export const STATE_ENCODINGS = ['juce-memoryblock', 'vst3-vc2', 'valuetree', 'au-classinfo', 'raw'] as const;
export type StateEncoding = (typeof STATE_ENCODINGS)[number];

export type ClassifiedState =
  | { kind: 'state'; text: string; encoding: StateEncoding }
  | { kind: 'none' }
  | { kind: 'not-carried'; why: string };

/** RFC 4648 base64 text (whitespace allowed, as the core's decoder does): no other character. */
export function looksBase64(text: string): boolean {
  const t = text.replace(/\s+/g, '');
  return t.length > 0 && t.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(t);
}

/** `tracks.preset_state` as the blob the core converts, by v1's own reading of the column. */
export function classifyPresetState(column: string | null | undefined): ClassifiedState {
  if (column === null || column === undefined || column.trim() === '') return { kind: 'none' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(column);
  } catch {
    // v1: not JSON = a legacy bare-base64 state, restored through the ValueTree path.
    return looksBase64(column) ? { kind: 'state', text: column.trim(), encoding: 'valuetree' } : { kind: 'not-carried', why: 'a saved state that is neither the wrapper nor base64' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'not-carried', why: 'a saved state of an unknown shape' };
  const w = parsed as { pluginState?: unknown; stateType?: unknown };
  if (w.pluginState === undefined || w.pluginState === null || w.pluginState === '') {
    // An old preset choice ({synth, eq, …}) or an empty wrapper: v1 restores nothing from it.
    return Object.keys(w).length === 0 ? { kind: 'none' } : { kind: 'not-carried', why: 'a saved preset choice with no plugin state' };
  }
  if (typeof w.pluginState !== 'string') return { kind: 'not-carried', why: 'a saved state whose pluginState is not text' };
  let encoding: StateEncoding;
  if (w.stateType === 'raw') encoding = 'raw';
  else if (w.stateType === 'valuetree' || w.stateType === undefined) encoding = 'valuetree';
  else return { kind: 'not-carried', why: `a saved state of an unknown type (${String(w.stateType).slice(0, 32)})` };
  if (!looksBase64(w.pluginState)) return { kind: 'not-carried', why: `a ${encoding} saved state that is not base64` };
  return { kind: 'state', text: w.pluginState, encoding };
}

/** A freeze snapshot plugin's state (`stateFormat` + `state`), by v1's own capture. */
export function classifySnapshotState(stateFormat: string, state: string | undefined): ClassifiedState {
  if (stateFormat === 'none' || !state) return { kind: 'none' };
  if (stateFormat !== 'raw' && stateFormat !== 'valuetree') return { kind: 'not-carried', why: `a frozen state of an unknown format (${stateFormat.slice(0, 32)})` };
  if (!looksBase64(state)) return { kind: 'not-carried', why: `a frozen ${stateFormat} state that is not base64` };
  return { kind: 'state', text: state, encoding: stateFormat };
}

/** S-557: a panel-bus FX blob entry's `rawState` (bus.ts: the raw path, getRawPluginState's base64). */
export function classifyRawStateText(text: string): ClassifiedState {
  if (text.trim() === '') return { kind: 'none' };
  return looksBase64(text) ? { kind: 'state', text: text.trim(), encoding: 'raw' } : { kind: 'not-carried', why: 'a bus effect state that is not base64' };
}
