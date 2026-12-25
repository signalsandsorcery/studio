import {
  PluginError,
  type AwaitStateAppliedOptions,
  type StateApplyVerdict,
  type InstrumentDescriptor,
  type DrumKit,
  type InstrumentSampler,
  type InstrumentLibraryScan,
  type ListAudioFilesOptions,
  type PluginSynthInfo,
  type ScanInstrumentLibraryOptions,
} from '../../../shared/types/plugin-sdk.types';
import type { BridgeResult, PluginParameterInfo } from '../../../audio-engine/bridge-interface';
import { scheduleProjectSave } from '../debounced-project-save';
// Cross-machine sample-path repair — moved into drum-kit-service.ts (Phase 2)
// alongside the extracted applyDrumKit; re-imported here for the multi-zone
// instrument-sampler path, which stays in this mixin.
import { reRootSamplePath } from '../drum-kit-service';
import type { PluginHostImplCore } from '../plugin-host-impl';
import { stillLooking } from './bus';
import { scanInstrumentLibrary, walkAudioFiles } from '../instrument-library-scan';
import { assertPluginMayRead, readTextUpTo } from '../plugin-reads';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Instrument / synth-plugin methods for PluginHostImpl, extracted as a mixin from
 * plugin-host-impl.ts (god-file split W8): loadSynthPlugin, removePlugin,
 * isPluginAvailable, getAvailableInstruments, getTrackInstrument, the instrument
 * editor window (show/hide), drum-kit + sampler setup, and the audio-file
 * helpers (listAudioFiles, readTextFile). The cross-called plugin-state methods
 * (setPluginState, getPluginState, getTrackPlugins, setTrackInstrument,
 * saveCustomInstrumentState) stay in Core; reached via protected/public members.
 */
/**
 * Collapse a plugin parameter name to a comparison token: lowercase,
 * alphanumerics only. "A Amp EG Attack" and "a_amp_eg_attack" — the legacy host
 * and pedalboard renderings of one plugin parameter — both become
 * "aampegattack". Exported for tests.
 */
export function normalizeParamName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Resolved parameter tables per `trackId:pluginIndex`.
 *
 * `plugin.listParameters` returns ~776 entries for Surge XT, and a morph dial
 * writing six tracks re-fetched all of them on EVERY move — the dominant cost
 * in what read as sluggish morphing. A loaded plugin's parameter list is
 * fixed, so it is cached; `invalidateParamCache` clears an entry when the
 * instrument chain changes.
 */
/**
 * Below this, a parameter list is assumed to be a mid-load partial and is not
 * cached (Surge XT reports ~776; a trivial utility plugin far fewer, which is
 * fine — it simply re-lists each call).
 */
const MIN_CACHEABLE_PARAM_COUNT = 64;

/**
 * Parameter writes issued concurrently. The engine matches RPC responses by
 * request id, so these pipeline; the bound keeps a fast dial sweep from
 * queueing an unbounded number of in-flight requests on one socket.
 */
const PARAM_WRITE_CONCURRENCY = 16;

const paramTableCache = new Map<
  string,
  {
    byName: Map<string, number>;
    byNormalized: Map<string, number>;
    info: Array<{ name: string; currentValue?: number; rangeMin?: number; rangeMax?: number }>;
    /**
     * Values as they were BEFORE any relative write, per parameter index.
     *
     * Relative deltas must be absolute with respect to a fixed origin, not the
     * drifting live value: a morph dial sends "delta from centre" on every
     * move, so applying each against the latest reading would accumulate and
     * the dial would never return to the original sound. Captured once and
     * held until the preset/instrument changes.
     */
    relativeBase: Map<number, number>;
  }
>();

/** S-631: whether a resolved table is cached under `cacheKey` (a core project's caller skips its own list then). */
export function hasCachedParamTable(cacheKey: string): boolean {
  return paramTableCache.has(cacheKey);
}

export function invalidateParamCache(trackId?: string): void {
  if (!trackId) {
    paramTableCache.clear();
    return;
  }
  for (const key of [...paramTableCache.keys()]) {
    // S-631: a core project's tables are keyed `core:<trackId>:<slot id>`
    if (key.startsWith(`${trackId}:`) || key.startsWith(`core:${trackId}:`)) paramTableCache.delete(key);
  }
}

/** The engine slice the name-resolved write needs (the legacy engine, or the engine core: the same two methods). */
export interface SynthParamEngine {
  listPluginParameters(trackId: string, pluginIndex: number): Promise<BridgeResult<PluginParameterInfo[]>>;
  setPluginParameter(trackId: string, pluginIndex: number, paramIndex: number, value: number): Promise<BridgeResult<{ success: boolean }>>;
}

/**
 * `setSynthParameters`'s body (SDK 2.57): names resolved over one `plugin.listParameters` (exact, then normalized),
 * the table cached under `cacheKey` once it looks complete, then the writes pipelined. Shared by the legacy host and
 * a core project's (S-631: the core lists an External's parameters by the legacy host's names and sets them by index).
 */
export async function writeSynthParametersByName(
  engine: SynthParamEngine,
  req: { trackId: string; params: Record<string, number>; pluginIndex: number; options?: { relative?: boolean; skipUnknown?: boolean }; cacheKey: string }
): Promise<void> {
  const { trackId, params, pluginIndex, options, cacheKey } = req;
  const names = Object.keys(params);
  if (names.length === 0) return;
  let table = paramTableCache.get(cacheKey);
  if (!table) {
    const listed = await engine.listPluginParameters(trackId, pluginIndex);
    if (!listed.ok || !listed.data) {
      throw new PluginError(
        'ENGINE_ERROR',
        `Could not read parameters for track ${trackId}: ${listed.error ?? 'unknown'}`
      );
    }
    // Callers may hold either naming convention for the SAME underlying plugin
    // parameters: the legacy engine reports display names ("A Amp EG Attack") while
    // offline tooling built on pedalboard snake_cases them
    // ("a_amp_eg_attack"). Both normalize to the same token, so resolution
    // is exact-name first, normalized second.
    const byName = new Map<string, number>();
    const byNormalized = new Map<string, number>();
    listed.data.forEach((info, i) => {
      byName.set(info.name, i);
      const norm = normalizeParamName(info.name);
      if (!byNormalized.has(norm)) byNormalized.set(norm, i);
    });
    table = {
      byName, byNormalized, info: listed.data,
      relativeBase: new Map<number, number>(),
    };
    // Only cache a list that looks complete. A plugin queried mid-load can
    // report a short list, and caching that would make the shortfall
    // permanent for the life of the track.
    if (listed.data.length >= MIN_CACHEABLE_PARAM_COUNT) {
      paramTableCache.set(cacheKey, table);
    }
  }
  const resolve = (n: string): number | undefined =>
    table.byName.get(n) ?? table.byNormalized.get(normalizeParamName(n));

  const unknown = names.filter((n) => resolve(n) === undefined);
  // Strict by default: a snapshot restore that half-applies corresponds to
  // no real sound. But a GESTURE (relative morph) is different — dropping a
  // parameter the plugin does not expose still moves the sound in the
  // requested direction, whereas refusing makes the whole track inert. One
  // unresolvable name used to silence an entire synth.
  const lenient = options?.skipUnknown ?? options?.relative ?? false;
  if (unknown.length > 0) {
    if (!lenient) {
      throw new PluginError(
        'VALIDATION_ERROR',
        `Unknown parameter(s) on track ${trackId}: ${unknown.slice(0, 5).join(', ')}` +
          (unknown.length > 5 ? ` (+${unknown.length - 5} more)` : '')
      );
    }
    if (unknown.length === names.length) {
      throw new PluginError(
        'VALIDATION_ERROR',
        `No requested parameter exists on track ${trackId} ` +
          `(is the instrument the one these values were measured on?)`
      );
    }
    console.warn(
      `[PluginHost] setSynthParameters: skipping ${unknown.length} ` +
        `unresolved parameter(s) on track ${trackId}: ${unknown.slice(0, 5).join(', ')}`
    );
  }

  // Resolve every write first, THEN issue them. A tour position moves ~80
  // parameters per track and the engine has no batch parameter RPC, so this
  // is ~80 round-trips; awaiting each one in turn measured 800 ms per track
  // (~5 s to move all six), which reads as a laggy dial and hides the morph
  // behind stale audio. The RPC client matches responses by request id, so
  // requests pipeline safely — bounded so a sweep cannot flood the socket.
  const writes: Array<{ name: string; idx: number; target: number }> = [];
  for (const [name, value] of Object.entries(params)) {
    const idx = resolve(name);
    if (idx === undefined) continue;   // lenient path: skip and keep going
    // Relative mode: `value` is a DELTA applied to the parameter's live
    // value, clamped to its declared range. This is what lets a morph ride
    // ON TOP of whatever preset the track currently runs instead of snapping
    // every parameter to the absolute operating point the artifact was
    // measured at.
    const info = table.info[idx];
    let target = value;
    if (options?.relative) {
      if (!table.relativeBase.has(idx)) {
        table.relativeBase.set(idx, info.currentValue ?? 0);
      }
      const base = table.relativeBase.get(idx) as number;
      target = Math.min(
        info.rangeMax ?? 1,
        Math.max(info.rangeMin ?? 0, base + value)
      );
    }
    writes.push({ name, idx, target });
  }

  for (let i = 0; i < writes.length; i += PARAM_WRITE_CONCURRENCY) {
    const batch = writes.slice(i, i + PARAM_WRITE_CONCURRENCY);
    const results = await Promise.all(
      batch.map((w) =>
        engine.setPluginParameter(trackId, pluginIndex, w.idx, w.target)
      )
    );
    results.forEach((result, j) => {
      if (!result.ok) {
        throw new PluginError(
          'ENGINE_ERROR',
          `Failed to set "${batch[j].name}" on track ${trackId}: ${result.error ?? 'unknown'}`
        );
      }
    });
  }
}

export function InstrumentMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {

  async loadSynthPlugin(trackId: string, pluginName: string): Promise<number> {
    this.assertCapability('requiresSurgeXT');
    this.assertOwned(trackId);
    // Freeze gate (§8.1 revision): changing the instrument chain is a sound
    // edit — lift the freeze first (or refuse when its plugins are missing).
    const { autoUnfreezeForSoundEdit } = await import('../track-freeze-service');
    await autoUnfreezeForSoundEdit(trackId, `load plugin "${pluginName}"`);
    invalidateParamCache(trackId);
    const engine = await this.getEngine();
    const result = await engine.loadPlugin(trackId, pluginName);
    if (!result.ok) {
      throw new PluginError(
        'PLUGIN_NOT_FOUND',
        `Failed to load plugin "${pluginName}": ${result.error ?? 'Not found'}`
      );
    }
    // Return the plugin index (assuming it's appended at end)
    const pluginsResult = await engine.getPluginList(trackId);
    const pluginCount = (pluginsResult.ok && pluginsResult.data)
      ? pluginsResult.data.length
      : 1;
    return pluginCount - 1;
  }

  /**
   * Set several of a synth's parameters BY NAME in one call.
   *
   * The engine addresses parameters by index (`plugin.setParameter`), but a
   * caller holding a precomputed patch state knows names, not positions — and
   * indices are not stable across plugin versions. So this resolves names once
   * against `listPluginParameters` and then writes each value.
   *
   * Unknown names are reported rather than silently dropped: a morph snapshot
   * that half-applies is worse than one that refuses, because the resulting
   * sound belongs to no verified control position.
   *
   * @since SDK 2.57.0
   */
  async setSynthParameters(
    trackId: string,
    params: Record<string, number>,
    pluginIndex = 0,
    options?: { relative?: boolean; skipUnknown?: boolean }
  ): Promise<void> {
    this.assertCapability('requiresSurgeXT');
    this.assertOwned(trackId);
    if (Object.keys(params).length === 0) return;
    const engine = await this.getEngine();
    await writeSynthParametersByName(engine, { trackId, params, pluginIndex, ...(options ? { options } : {}), cacheKey: `${trackId}:${pluginIndex}` });
  }

  /**
   * Apply a Surge XT .fxp preset file to a track's instrument, by path.
   *
   * Converts the fxp chunk into the legacy `<PLUGIN>` state format
   * (surge-state-wrapper — byte-round-trip-verified against bundled presets)
   * and pushes it through the normal setPluginState path, then persists it as
   * the track's durable sound identity so drift checks and reopen restore see
   * the preset, not just the live engine state.
   *
   * @since SDK 2.58.0
   */
  async applySurgeFxpPreset(
    trackId: string,
    fxpPath: string,
    pluginIndex = 0
  ): Promise<void> {
    this.assertCapability('requiresSurgeXT');
    this.assertOwned(trackId);
    const { readSurgeFxpState } = await import('../surge-fxp-read');
    const { stateB64, resolvedPath } = await readSurgeFxpState(fxpPath);
    const path = await import('path');
    invalidateParamCache(trackId);   // preset change moves every value
    const engine = await this.getEngine();
    const result = await engine.setPluginState(trackId, pluginIndex, stateB64);
    if (!result.ok) {
      throw new PluginError(
        'ENGINE_ERROR',
        `Failed to apply preset to track ${trackId}: ${result.error ?? 'unknown'}`
      );
    }
    await this.persistTrackPresetState?.(trackId, {
      state: stateB64,
      stateType: 'valuetree',
      name: path.basename(resolvedPath).replace(/\.fxp$/i, ''),
    });
  }

  async removePlugin(trackId: string, pluginIndex: number): Promise<void> {
    this.assertOwned(trackId);
    // Freeze gate (§8.1 revision) — see loadSynthPlugin.
    const { autoUnfreezeForSoundEdit } = await import('../track-freeze-service');
    await autoUnfreezeForSoundEdit(trackId, 'remove a plugin');
    // indices shift and the removed plugin's values are gone: the cached
    // table (and its relative-write origin) no longer describe this track
    invalidateParamCache(trackId);
    const engine = await this.getEngine();
    const result = await engine.removePlugin(trackId, pluginIndex);
    if (!result.ok) {
      throw new PluginError(
        'ENGINE_ERROR',
        `Failed to remove plugin: ${result.error ?? 'Unknown error'}`
      );
    }
  }

  async isPluginAvailable(pluginName: string): Promise<boolean> {
    const { pluginScanCache } = await import('../plugin-scan-cache');
    try {
      return await pluginScanCache.isAvailableByName(pluginName);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[PluginHost:${this.pluginId}] isPluginAvailable scan error for ${pluginName}: ${msg}`);
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Instrument Plugin Selection
  // -------------------------------------------------------------------------

  async getAvailableInstruments(): Promise<InstrumentDescriptor[]> {
    const { pluginScanCache } = await import('../plugin-scan-cache');
    const instruments = await pluginScanCache.getAvailableInstruments();
    // As the lists of effects do: empty because nothing was looked at yet is not "none installed".
    if (instruments.length === 0 && pluginScanCache.isCacheValid === false) throw stillLooking();

    // Sort recently used instruments to the top
    let recentIds: string[] = [];
    if (this.dataService) {
      const recentJson = this.dataService.get('global', '', 'instruments:recent');
      if (typeof recentJson === 'string') {
        try {
          const parsed: unknown = JSON.parse(recentJson);
          if (Array.isArray(parsed)) {
            recentIds = parsed
              .filter((r: unknown): r is { pluginId: string } =>
                typeof r === 'object' && r !== null && 'pluginId' in r && typeof (r as { pluginId: unknown }).pluginId === 'string'
              )
              .map((r: { pluginId: string }) => r.pluginId);
          }
        } catch {
          // Ignore parse errors
        }
      }
    }

    if (recentIds.length === 0) return instruments;

    // Stable sort: recent first, then alphabetical
    const recentSet = new Set(recentIds);
    const recent: InstrumentDescriptor[] = [];
    const rest: InstrumentDescriptor[] = [];
    for (const inst of instruments) {
      if (recentSet.has(inst.pluginId)) {
        recent.push(inst);
      } else {
        rest.push(inst);
      }
    }
    // Sort recent by order in recentIds (most recent first)
    recent.sort((a: InstrumentDescriptor, b: InstrumentDescriptor) =>
      recentIds.indexOf(a.pluginId) - recentIds.indexOf(b.pluginId)
    );
    return [...recent, ...rest];
  }

  async getTrackInstrument(trackId: string): Promise<InstrumentDescriptor | null> {
    this.assertOwned(trackId);

    // Look up instrument_plugin_id from DB
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('instrument: the music DB rows');
    } catch {
      return null;
    }
  }

  /**
   * S-277 (SDK 3.22.0): did the plugin take the state the host just gave it? The engine's deferred
   * verdict (S-275) on the most recent host state write: the `pluginStateApplyFailed` event first,
   * the state digests as the fallback poll. Default slot: the track's instrument (the slot a sound
   * broadcast writes). Owned tracks only; otherwise never rejects ("can't tell" → 'unsupported').
   */
  async awaitStateApplied(trackId: string, opts: AwaitStateAppliedOptions = {}): Promise<StateApplyVerdict> {
    this.assertOwned(trackId);
    try {
      const engine = await this.getEngine();
      let pluginIndex = opts.pluginIndex;
      if (pluginIndex === undefined) {
        const plugins = await this.getTrackPlugins(trackId);
        const instrument = plugins.find(
          (p: PluginSynthInfo) => !p.name.includes('Volume') && !p.name.includes('Pan') && !p.name.includes('Level') && p.index >= 0
        );
        if (!instrument) return { status: 'unsupported' };
        pluginIndex = instrument.index;
      }
      const { awaitStateAppliedVerdict } = await import('../state-apply-verdict');
      return await awaitStateAppliedVerdict(engine, trackId, pluginIndex, opts.timeoutMs);
    } catch {
      return { status: 'unsupported' };
    }
  }

  // -------------------------------------------------------------------------
  // Instrument Editor Window
  // -------------------------------------------------------------------------

  async showInstrumentEditor(trackId: string): Promise<void> {
    this.assertOwned(trackId);
    const engine = await this.getEngine();

    // Find the instrument plugin (first non-utility plugin)
    const plugins = await this.getTrackPlugins(trackId);
    const instrumentPlugin = plugins.find(
      (p: PluginSynthInfo) =>
        !p.name.includes('Volume') &&
        !p.name.includes('Pan') &&
        !p.name.includes('Level') &&
        p.index >= 0
    );

    if (!instrumentPlugin) {
      throw new PluginError('PLUGIN_NOT_FOUND', 'No instrument plugin found on track', { trackId });
    }

    // Only third-party instruments reset their patch when the native editor
    // attaches; the engine arms its snapshot/restore guard only when we ask.
    // Default Surge XT never self-resets, so it opts out — which also means the
    // guard can never revert a Surge preset shuffle done with the editor open.
    const guardEditorReset = !instrumentPlugin.name.includes('Surge');
    const result = await engine.showPluginEditor(trackId, instrumentPlugin.index, guardEditorReset);
    // S-164: a frozen (dormant) instrument while the main transport plays — the engine won't wake it
    // (that would interrupt playback). A calm word instead of a failure; it wakes on stop for next time.
    const { isDeferredUntilStop, deferredEditorOpen } = await import('../dormant-wake-deferral');
    if (isDeferredUntilStop(result)) {
      await deferredEditorOpen(engine, trackId, instrumentPlugin.name);
      return;
    }
    if (!result.ok || !result.data?.success) {
      throw new PluginError('ENGINE_ERROR', `Failed to show editor: ${result.error ?? 'Unknown error'}`);
    }

    console.log(`[PluginHost:${this.pluginId}] Opened editor for track ${trackId}`);
  }

  async hideInstrumentEditor(trackId: string): Promise<void> {
    this.assertOwned(trackId);
    const engine = await this.getEngine();

    const plugins = await this.getTrackPlugins(trackId);
    const instrumentPlugin = plugins.find(
      (p: PluginSynthInfo) =>
        !p.name.includes('Volume') &&
        !p.name.includes('Pan') &&
        !p.name.includes('Level') &&
        p.index >= 0
    );

    if (!instrumentPlugin) {
      return; // No plugin to hide editor for
    }

    await engine.hidePluginEditor(trackId, instrumentPlugin.index);
    console.log(`[PluginHost:${this.pluginId}] Closed editor for track ${trackId}`);
  }

  // -------------------------------------------------------------------------
  // Drum Sampler
  // -------------------------------------------------------------------------

  async setTrackDrumKit(trackId: string, kit: DrumKit): Promise<void> {
    this.assertOwned(trackId);
    if (!kit || typeof kit.samplePath !== 'string' || kit.samplePath.length === 0) {
      throw new PluginError('VALIDATION_ERROR', 'samplePath is required');
    }

    const engine = await this.getEngine();

    // Delegates to the extracted drum-kit-service (Phase 2) so the drum panel
    // and the `dsl_set_drum_kit` agent tool configure the sampler through ONE
    // implementation (sampler ensure → reRootSamplePath → setSamplerSingleSound
    // → tracks-row update → ORIGINAL-path restore key → debounced save) — same
    // pattern as track-sound-read.ts. The mixin keeps ONLY the host
    // bookkeeping (ownership assert + samplePath guard above).
    const { applyDrumKit } = await import('../drum-kit-service');
    await applyDrumKit({
      engine,
      engineTrackId: trackId,
      samplePath: kit.samplePath,
      projectId: this.projectId,
      // Pass the host's OWN scoped writer (pre-extraction behavior exactly,
      // including "null dataService ⇒ skip the restore key").
      dataService: this.dataService,
      logContext: `PluginHost:${this.pluginId}`,
      // Panel replays of persisted state (re-arm on scene/project load) are
      // engine-only: no freeze gate, no re-persist. User kit changes omit it.
      restore: kit.restore === true,
    });
  }

  // -------------------------------------------------------------------------
  // Pitched Instrument Sampler
  // -------------------------------------------------------------------------

  async setTrackInstrumentSampler(trackId: string, instrument: InstrumentSampler): Promise<void> {
    this.assertOwned(trackId);

    if (!instrument || !instrument.zones || instrument.zones.length === 0) {
      throw new PluginError('VALIDATION_ERROR', 'instrument.zones must contain at least one zone');
    }
    // Validate zones are disjoint and ordered low->high. The engine also
    // checks this server-side, but failing fast here gives a clearer error
    // and avoids a round-trip on obviously-bad input.
    let prevMax = -1;
    for (let i = 0; i < instrument.zones.length; i++) {
      const z = instrument.zones[i];
      if (
        typeof z.samplePath !== 'string' || z.samplePath.length === 0
        || typeof z.rootKey !== 'number' || z.rootKey < 0 || z.rootKey > 127
        || typeof z.minKey !== 'number' || z.minKey < 0 || z.minKey > 127
        || typeof z.maxKey !== 'number' || z.maxKey < 0 || z.maxKey > 127
        || z.minKey > z.maxKey
      ) {
        throw new PluginError('VALIDATION_ERROR', `zone ${i} has invalid fields`);
      }
      if (z.minKey <= prevMax) {
        throw new PluginError(
          'VALIDATION_ERROR',
          `zones must be disjoint and ordered low to high (zone ${i} minKey=${z.minKey} overlaps prevMax=${prevMax})`
        );
      }
      prevMax = z.maxKey;
    }

    // Panel replays of persisted state (re-arm on scene/project load) are
    // engine-only: no freeze gate, no re-persist. User instrument changes
    // omit the flag. Mirrors setTrackDrumKit / applyDrumKit.
    const isRestore = instrument.restore === true;

    // Freeze gate (§8.1 revision): swapping the instrument sampler is a
    // sound edit — lift the freeze first (or refuse when deps are missing).
    // A restore replay is exempt: it changes nothing the user hears, so the
    // freeze must survive it (the 2026-07-27 drum bug, same shape).
    if (!isRestore) {
      const { autoUnfreezeForSoundEdit } = await import('../track-freeze-service');
      await autoUnfreezeForSoundEdit(trackId, `set instrument "${instrument.name}"`);
    }

    const engine = await this.getEngine();
    // Sampler ensure (S-037): read the chain through the engine directly —
    // getTrackPlugins() returns [] on a failed read, which used to load a
    // second Sampler. A failed read throws ENGINE_ERROR; a restore only
    // reconfigures (never loads) and is a no-op on a frozen track.
    const { ensureSampler } = await import('../sampler-ensure');
    const ensured = await ensureSampler(engine, {
      engineTrackId: trackId,
      projectId: this.projectId,
      restore: isRestore,
      logContext: `PluginHost:${this.pluginId}`,
      label: 'instrument sampler',
    });
    if (ensured.kind === 'skipped') return;
    const samplerIndex = ensured.index;

    const setRes = await engine.setSamplerMultiZone(
      trackId,
      samplerIndex,
      instrument.zones.map(z => ({
        samplePath: reRootSamplePath(z.samplePath),
        rootKey: z.rootKey,
        minKey: z.minKey,
        maxKey: z.maxKey,
        openEnded: z.openEnded,
      })),
    );
    if (!setRes.ok) {
      throw new PluginError(
        'ENGINE_ERROR',
        `Failed to configure instrument sampler: ${setRes.error ?? 'Unknown error'}`
      );
    }

    if (isRestore) {
      // Replay of already-persisted state: the row values are exactly what
      // this call was loaded from, and a project save here would dirty the
      // document on every scene switch. Engine re-arm only.
      console.log(
        `[PluginHost:${this.pluginId}] setTrackInstrumentSampler (restore): track ${trackId} → "${instrument.name}" (${instrument.zones.length} zones)`
      );
      return;
    }

    // Reflect the instrument on the tracks row so the panel can show a
    // meaningful name and downstream features recognize it as a custom
    // instrument. Mirrors the setTrackDrumKit persistence path.
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('instrument: the music DB rows');
    } catch (err: unknown) {
      console.warn(`[PluginHost:${this.pluginId}] Failed to persist instrument (non-fatal):`, err);
    }

    scheduleProjectSave(engine);
    console.log(
      `[PluginHost:${this.pluginId}] setTrackInstrumentSampler: track ${trackId} → "${instrument.name}" (${instrument.zones.length} zones)`
    );
  }

  // -------------------------------------------------------------------------
  // Filesystem (sample library scanning)
  // -------------------------------------------------------------------------

  async listAudioFiles(rootPath: string, options?: ListAudioFilesOptions): Promise<string[]> {
    if (typeof rootPath !== 'string' || rootPath.length === 0) {
      throw new PluginError('VALIDATION_ERROR', 'rootPath is required');
    }
    await assertPluginMayRead(this.pluginId, rootPath, [this.getDataDirectory(), ...this.pickedPaths]);
    // S-223: the one walker — scanInstrumentLibrary walks with it too, so both see the same order.
    return walkAudioFiles(rootPath, options?.extensions ?? ['.wav'], options?.recursive ?? false);
  }

  /**
   * S-223 / 2B (D-094, SDK 3.21.0): the instrument pack's scan — the walk + every prompt / manifest
   * read, done here and cached in main per pack version (it survives renderer reloads). Lock-free in
   * ipc-plugin-host (state-free).
   */
  async scanInstrumentLibrary(root: string, opts?: ScanInstrumentLibraryOptions): Promise<InstrumentLibraryScan> {
    if (typeof root !== 'string' || root.length === 0) {
      throw new PluginError('VALIDATION_ERROR', 'root is required');
    }
    await assertPluginMayRead(this.pluginId, root, [this.getDataDirectory(), ...this.pickedPaths]);
    return scanInstrumentLibrary(root, { refresh: opts?.refresh === true });
  }

  async readTextFile(absolutePath: string): Promise<string | null> {
    if (typeof absolutePath !== 'string' || absolutePath.length === 0) {
      throw new PluginError('VALIDATION_ERROR', 'absolutePath is required');
    }

    await assertPluginMayRead(this.pluginId, absolutePath, [this.getDataDirectory(), ...this.pickedPaths]);
    return readTextUpTo(absolutePath);
  }
  };
}
