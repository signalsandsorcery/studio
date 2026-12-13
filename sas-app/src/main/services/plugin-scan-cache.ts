/**
 * Plugin Scan Cache Service
 *
 * Caches the results of engine.scanPlugins() to avoid repeated 20+ second scans.
 * Splits the scan into instrument (isSynth === true) and FX (isSynth === false)
 * lists, each in two flavors: PICKER-facing (getAvailableInstruments /
 * getAvailableFx — macOS system Audio Units and non-effect component categories
 * hidden, multi-format installs collapsed to one VST3-preferred entry) and full
 * lookup lists (every other accessor — saved projects that reference
 * picker-hidden plugins still resolve).
 */

import type { InstrumentDescriptor } from '../../shared/types/plugin-sdk.types';
import type { UnsupportedPluginDescriptor } from '../../audio-engine/bridge-interface';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { CORE_FIRST_SCAN_TIMEOUT_MS, coreFirstScanInFlight, coreFirstScanPhase, corePendingRead } from './core-first-scan';

/** Raw plugin descriptor returned by the engine scan */
interface EnginePluginDescriptor {
  pluginId: string;
  name: string;
  manufacturer: string;
  type: string;
  category: string;
  numInputs: number;
  numOutputs: number;
  isSynth: boolean;
  version?: string;
  /**
   * The engine core's VST3 class id (32 hex, ADR 0006 D15: what a loaded slot's `identifier` holds), when the core's
   * `plugin.scan` sends it (G1). The C++ engine never does.
   */
  classId?: string;
}

/**
 * S-555 r3 (B1): the longest a read waits for the core's running first scan, the 60 s it used to wait on its own
 * request; past it the read is served what is there, uncached, so the worst case is never worse than before.
 */
export const CORE_FIRST_SCAN_WAIT_MS = 60_000;

/** True when `p` settles within `ms` (it is never rejected here: a rejection counts as settled). */
async function waitAtMost(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const settledInTime = await Promise.race([
    p.then(() => true, () => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
      (timer as { unref?: () => void }).unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return settledInTime;
}

/** Cache TTL in milliseconds (10 minutes) */
const CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * AU component-type categories (the AU format's getCategory
 * strings) that pass the binary isSynth split — they are "not an instrument" —
 * but are not insertable audio effects either: mixers, panners, sound
 * generators (AUSpeechSynthesis, AUAudioFilePlayer) and MIDI processors.
 * Exact-match only: VST3 pipe-separated categories ("Fx|Delay") never collide.
 */
const NON_EFFECT_CATEGORIES = new Set(['Generator', 'Mixer', 'Panner', 'MidiEffects']);

/**
 * macOS system Audio Units (Apple-manufactured AU components). Hidden from the
 * PICKER surfaces — a user hunting a custom synth or a third-party FX insert
 * never wants AUSampler/DLSMusicDevice or the AUDelay/AUMatrixMixer family —
 * but kept fully resolvable through every lookup accessor so saved projects
 * that reference them keep loading and classifying correctly.
 */
function isAppleSystemAu(d: EnginePluginDescriptor): boolean {
  return d.type.toLowerCase() === 'au' && d.manufacturer === 'Apple';
}

/**
 * Format ranking used when the SAME plugin is installed in more than one
 * format. VST3 wins, mirroring the engine's own name-resolution preference
 * (PluginManager.cpp `loadPlugin`, [SAS-FIX 2026-06-14]): the bundled Surge
 * presets are VST3-format state blobs, and the AU wrapper silently no-ops
 * `setStateInformation` for them. An unranked/unknown format sorts last.
 */
const FORMAT_PREFERENCE: readonly string[] = ['vst3', 'vst', 'au', 'internal'];

function formatRank(d: EnginePluginDescriptor): number {
  const rank = FORMAT_PREFERENCE.indexOf(d.type.toLowerCase());
  return rank === -1 ? FORMAT_PREFERENCE.length : rank;
}

/**
 * Collapse multi-format installs of one plugin to a single PICKER entry.
 * Kontakt 8, Surge XT, KNOCK and friends ship both a VST3 and an AU component,
 * so a raw scan lists each of them twice with nothing in the row to tell the
 * two apart. Keyed on name + manufacturer (case-insensitive) so same-named
 * plugins from different vendors stay distinct, and applied per-list so a
 * vendor shipping an instrument and an effect under one name keeps both.
 *
 * Ties within a format (e.g. two VST3 builds installed at different paths)
 * keep the first scanned entry. PICKER surfaces only — every lookup accessor
 * stays on the full classified lists, so a saved project pointing at the AU
 * copy still resolves.
 */
function dedupeByPreferredFormat(
  descriptors: EnginePluginDescriptor[]
): EnginePluginDescriptor[] {
  const winners = new Map<string, EnginePluginDescriptor>();
  for (const d of descriptors) {
    const key = `${d.name.trim().toLowerCase()}\u0000${d.manufacturer.trim().toLowerCase()}`;
    const incumbent = winners.get(key);
    if (!incumbent || formatRank(d) < formatRank(incumbent)) {
      winners.set(key, d);
    }
  }
  return Array.from(winners.values());
}

class PluginScanCacheServiceImpl {
  private instruments: InstrumentDescriptor[] = [];
  private fx: InstrumentDescriptor[] = [];
  private pickableInstruments: InstrumentDescriptor[] = [];
  private pickableFx: InstrumentDescriptor[] = [];
  private allPlugins: EnginePluginDescriptor[] = [];
  private unsupported: UnsupportedPluginDescriptor[] = [];
  /** Plugin names (lowercased) already announced via toast this session */
  private toastedUnsupportedKeys = new Set<string>();
  private lastScanTime = 0;
  private scanPromise: Promise<void> | null = null;
  /** Whether a scan result (even an empty one) has filled the lists yet. (Was `scannedFor`, the engine kind that
   * answered; the core is the only engine, so only "filled yet" is left of it.) */
  private populated = false;

  /**
   * Instrument plugins for the PICKER surfaces (TrackDrawer Synth tab, agent
   * tools): isSynth === true, minus macOS system Audio Units (AUSampler,
   * AUMIDISynth, DLSMusicDevice), with multi-format installs (Kontakt 8 as
   * both VST3 and AU) collapsed to one VST3-preferred row. Lookup accessors
   * below stay unfiltered. Triggers a scan if cache is empty or expired.
   */
  async getAvailableInstruments(): Promise<InstrumentDescriptor[]> {
    await this.ensureCachePopulated();
    return this.pickableInstruments;
  }

  /**
   * FX plugins for the PICKER surfaces — panel-bus strip and per-track
   * external-FX section (docs/panel-bus.md §8): isSynth === false, minus
   * macOS system Audio Units, minus non-effect component categories
   * (Generator/Mixer/Panner/MidiEffects — see NON_EFFECT_CATEGORIES), and
   * with multi-format installs collapsed to one VST3-preferred row. Same
   * descriptor shape as instruments, deliberately: the SDK picker components
   * consume one type. Lookup accessors below stay unfiltered.
   */
  async getAvailableFx(): Promise<InstrumentDescriptor[]> {
    await this.ensureCachePopulated();
    return this.pickableFx;
  }

  /**
   * S-574: the FX list with why it is what it is. `notReady`: the engine core's first plugin scan is pending or still
   * running and this read was served what the cache held for the core (nothing yet), uncached (S-555's
   * serveCoreUncached): an EMPTY list then means "not scanned yet", never "no effects installed".
   */
  async getAvailableFxStatus(): Promise<{ list: InstrumentDescriptor[]; notReady: boolean; why: string }> {
    await this.ensureCachePopulated();
    const notReady = !this.isCacheValid;
    let why = `core scan list (${this.allPlugins.length} plugin(s) scanned, ${this.fx.length} effect(s), ${this.pickableFx.length} pickable)`;
    if (notReady) {
      let phase = 'unknown';
      try {
        const { coreFirstScanPhase } = await import('./core-first-scan');
        phase = coreFirstScanPhase();
      } catch {
        phase = 'unknown';
      }
      why = `the new engine's first plugin scan is not finished (phase ${phase}); served uncached`;
    }
    return { list: this.pickableFx, notReady, why };
  }

  /**
   * Look up an FX plugin by its stable pluginId.
   */
  async getFxByPluginId(pluginId: string): Promise<InstrumentDescriptor | undefined> {
    await this.ensureCachePopulated();
    return this.fx.find((f: InstrumentDescriptor) => f.pluginId === pluginId);
  }

  /**
   * Check if a specific instrument plugin is available by pluginId.
   */
  async isInstrumentAvailable(pluginId: string): Promise<boolean> {
    await this.ensureCachePopulated();
    return this.instruments.some(
      (i: InstrumentDescriptor) => i.pluginId === pluginId
    );
  }

  /**
   * Look up an instrument by its stable pluginId.
   */
  /**
   * Core projects: the scan entry of a loaded slot's class id (`classId`, sent by the engine core's scan), with
   * whether it is an instrument; undefined when the scan sent no class ids or does not list it.
   */
  async getByClassId(classId: string): Promise<{ descriptor: InstrumentDescriptor; instrument: boolean } | undefined> {
    await this.ensureCachePopulated();
    const want = classId.toLowerCase();
    const d = this.allPlugins.find((x: EnginePluginDescriptor) => typeof x.classId === 'string' && x.classId.toLowerCase() === want);
    return d ? { descriptor: this.toInstrumentDescriptor(d), instrument: d.isSynth } : undefined;
  }

  /**
   * #619: {@link getByClassId} from what the cache already holds, never starting a read of the engine: for a listing
   * (a panel's track handles) that must stay off the engine. Undefined when the cache does not hold it (yet).
   */
  peekByClassId(classId: string): { descriptor: InstrumentDescriptor; instrument: boolean } | undefined {
    const want = classId.toLowerCase();
    const d = this.allPlugins.find((x: EnginePluginDescriptor) => typeof x.classId === 'string' && x.classId.toLowerCase() === want);
    return d ? { descriptor: this.toInstrumentDescriptor(d), instrument: d.isSynth } : undefined;
  }

  async getInstrumentByPluginId(pluginId: string): Promise<InstrumentDescriptor | undefined> {
    await this.ensureCachePopulated();
    return this.instruments.find(
      (i: InstrumentDescriptor) => i.pluginId === pluginId
    );
  }

  /**
   * Stable pluginIds of every scanned INSTRUMENT (isSynth === true). Used by
   * the track external-FX service to tell a track's instrument apart from its
   * FX inserts when both are external (VST3/AU) plugins on the same chain.
   */
  async getInstrumentPluginIdSet(): Promise<ReadonlySet<string>> {
    await this.ensureCachePopulated();
    return new Set(this.instruments.map((i: InstrumentDescriptor) => i.pluginId));
  }

  /**
   * Stable pluginIds of every scanned FX plugin (isSynth === false).
   */
  async getFxPluginIdSet(): Promise<ReadonlySet<string>> {
    await this.ensureCachePopulated();
    return new Set(this.fx.map((f: InstrumentDescriptor) => f.pluginId));
  }

  /**
   * Check whether any scanned VST/AU plugin (instrument or FX) matches the
   * given display name (case-insensitive exact match on name). Used by
   * `PluginHost.isPluginAvailable()` to gate operations that need a specific
   * VST loaded.
   */
  async isAvailableByName(name: string): Promise<boolean> {
    await this.ensureCachePopulated();
    const lowerName = name.toLowerCase();
    return this.allPlugins.some(
      (d: EnginePluginDescriptor) => d.name.toLowerCase() === lowerName
    );
  }

  /**
   * Look up an instrument by display name (case-insensitive partial match).
   */
  async getInstrumentByName(name: string): Promise<InstrumentDescriptor | undefined> {
    await this.ensureCachePopulated();
    const lowerName = name.toLowerCase();
    return this.instruments.find(
      (i: InstrumentDescriptor) => i.name.toLowerCase().includes(lowerName)
    );
  }

  /**
   * Force a re-scan of available plugins. Passes rescan:true so the engine
   * re-walks the plugin directories (picks up mid-session installs) instead
   * of serving its known-list fast path.
   *
   * Pass `{ clearBlacklist: true }` for a user-initiated rescan: it also drops
   * the engine's dead-man's-pedal blacklist so a plugin that crashed a prior
   * probe (e.g. a licensed FX not yet activated when it was first scanned) is
   * re-tried. Without it, a blacklisted plugin never reappears even on rescan.
   */
  async refresh(options?: { clearBlacklist?: boolean }): Promise<void> {
    this.lastScanTime = 0;
    this.scanPromise = null;
    await this.ensureCachePopulated(true, options?.clearBlacklist ?? false);
  }

  /**
   * Files on the engine's dead-man's-pedal blacklist (crashed scan probes;
   * persisted engine-side in Settings.xml). Read-through, best-effort: an
   * unreachable engine yields [] — callers must treat that as "unknown", not
   * "nothing blacklisted". Used to tell "not installed" apart from
   * "blacklisted after a crash" in dependency reports (different remedies:
   * install vs rescan).
   */
  async getBlacklistedFiles(): Promise<readonly string[]> {
    try {
      const engine = await getSharedEngine();
      const result = await engine.getPluginBlacklist();
      return result.ok && Array.isArray(result.data) ? result.data : [];
    } catch {
      return [];
    }
  }

  /**
   * Plugins installed on this machine but EXCLUDED from scan results because
   * their binaries cannot run in this process (wrong CPU architecture — e.g.
   * an Intel-only build on an Apple Silicon host; the 2026-08-31 Vital
   * SIGTRAP). Refreshed on every engine scan; each NEWLY seen exclusion is
   * announced once per session via a toast carrying the actual remedy, so
   * "I installed it but it never appeared" is explained instead of silent.
   * Best-effort: engine unreachable or older binary ⇒ [].
   */
  async getUnsupportedPlugins(): Promise<readonly UnsupportedPluginDescriptor[]> {
    await this.ensureCachePopulated();
    return this.unsupported;
  }

  /**
   * Populate the cache from an external scan result (e.g., from initial engine connection).
   * This avoids a duplicate scan if the caller already has results.
   */
  populateFromScanResult(descriptors: EnginePluginDescriptor[]): void {
    this.populated = true;
    this.allPlugins = descriptors;
    const byName = (a: InstrumentDescriptor, b: InstrumentDescriptor): number =>
      a.name.localeCompare(b.name);
    const synths = descriptors.filter((d: EnginePluginDescriptor) => d.isSynth);
    const nonSynths = descriptors.filter((d: EnginePluginDescriptor) => !d.isSynth);

    // Full classified lists — back every lookup accessor (resolve-by-id/name,
    // availability checks, external-FX chain classification) so plugins hidden
    // from the pickers still resolve for saved projects.
    this.instruments = synths
      .map((d: EnginePluginDescriptor) => this.toInstrumentDescriptor(d))
      .sort(byName);
    this.fx = nonSynths
      .map((d: EnginePluginDescriptor) => this.toInstrumentDescriptor(d))
      .sort(byName);

    // Picker-facing subsets — what getAvailableInstruments/getAvailableFx
    // surface to the TrackDrawer Pick tab, the external-FX / panel-bus
    // pickers, and the agent tools. Excluded rows are dropped BEFORE the
    // multi-format dedup, so a plugin whose VST3 copy is picker-hidden (e.g.
    // categorised Generator) can still surface through its AU copy.
    this.pickableInstruments = dedupeByPreferredFormat(
      synths.filter((d: EnginePluginDescriptor) => !isAppleSystemAu(d))
    )
      .map((d: EnginePluginDescriptor) => this.toInstrumentDescriptor(d))
      .sort(byName);
    this.pickableFx = dedupeByPreferredFormat(
      nonSynths.filter(
        (d: EnginePluginDescriptor) =>
          !isAppleSystemAu(d) && !NON_EFFECT_CATEGORIES.has(d.category)
      )
    )
      .map((d: EnginePluginDescriptor) => this.toInstrumentDescriptor(d))
      .sort(byName);

    this.lastScanTime = Date.now();
    this.scanPromise = null;
  }

  /** Number of cached instruments (for testing) */
  get cachedCount(): number {
    return this.instruments.length;
  }

  /** Whether cache is populated and not expired */
  get isCacheValid(): boolean {
    return (
      this.lastScanTime > 0 &&
      (Date.now() - this.lastScanTime) < CACHE_TTL_MS
    );
  }

  // --- Private ---

  private async ensureCachePopulated(rescan = false, clearBlacklist = false): Promise<void> {
    if (this.isCacheValid) return;

    // Coalesce concurrent scan requests
    if (!this.scanPromise) {
      this.scanPromise = this.performScan(rescan, clearBlacklist);
    }
    const scan = this.scanPromise;
    // S-555 r4 (R3-S2): on the core a plain reader never waits on the cache's own long-bound request (up to ~14 min,
    // no toast) longer than CORE_FIRST_SCAN_WAIT_MS: past it, it is served what is there, uncached; the request goes
    // on and fills the cache when it lands. A rescan someone asked for waits for its answer, as before.
    if (!rescan && !clearBlacklist) {
      if (!(await waitAtMost(scan, CORE_FIRST_SCAN_WAIT_MS))) this.serveCoreUncached();
      return;
    }
    await scan;
  }

  private async performScan(rescan: boolean, clearBlacklist = false): Promise<void> {
    try {
      // S-555 r2: on the core, never race its first scan (core-first-scan.ts). The core's first plain plugin.scan of a
      // start walks every plugin: a 60 s read here used to join that walk, time out app-side and leave the cache
      // empty.
      const bound = await this.coreScanBound(rescan || clearBlacklist);
      if (bound === 'served') return;
      const engine = await getSharedEngine();
      const result = (rescan || clearBlacklist)
        ? await engine.scanPlugins({ rescan: true, clearBlacklist, timeoutMs: bound.timeoutMs })
        : await engine.scanPlugins({ timeoutMs: bound.timeoutMs });
      if (result.ok && result.data) {
        this.populateFromScanResult(result.data as EnginePluginDescriptor[]);
        await this.refreshUnsupported();
      } else {
        console.warn('[PluginScanCache] Scan failed:', result.error);
        if (this.instruments.length > 0) {
          // Keep stale cache if scan fails
          this.lastScanTime = Date.now();
        }
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn('[PluginScanCache] Scan error:', msg);
    } finally {
      this.scanPromise = null;
    }
  }

  /**
   * S-555 r2/r3, the core only: what a scan from this cache does about the core's first scan.
   * - running: wait for it, at most {@link CORE_FIRST_SCAN_WAIT_MS} (r3 B1: a run can hang on a dropped link until
   *   it is ended). It fills this cache under the core's kind, so a plain read is then `served` from that list; past
   *   the wait a plain read is served what is there, uncached. A rescan goes on after it (or after the wait);
   * - pending (armed, not started): a plain read does not ask while an open or a transition is in flight, or for the
   *   first {@link PENDING_CAP_MS} after the arm (asking would start the walk now); it is `served` what is there,
   *   uncached, so the next read asks again. Past the cap with no open in flight (r3 S3: the welcome screen, a failed
   *   open) the armed first scan starts, with its toast, and the read waits for it as above; never armed (its wiring
   *   failed), the read asks itself on the long bound. A rescan the user asked for goes on;
   * - settled: the core's record answers a plain request at once.
   * Every request that does go out carries the first scan's long bound (a rescan walks too).
   */
  private async coreScanBound(walk: boolean): Promise<'served' | { timeoutMs: number }> {
    // r4 (R3-S1): at most twice: a running first scan can end by an abort (a crash, a heal), which leaves the next
    // start `pending`; a plain read then goes through the pending rules again, never straight to its own request.
    for (let pass = 0; pass < 2; pass++) {
      if (!walk && coreFirstScanPhase() === 'pending') {
        const d = corePendingRead();
        if (d === 'wait') return this.serveCoreUncached();
        if (d === 'ask') return { timeoutMs: CORE_FIRST_SCAN_TIMEOUT_MS };
      }
      const running = coreFirstScanInFlight();
      if (!running) break;
      const finished = await waitAtMost(running, CORE_FIRST_SCAN_WAIT_MS);
      if (walk) break;
      if (!finished) return this.serveCoreUncached();
      if (this.isCacheValid) return 'served';
      if (coreFirstScanPhase() !== 'pending') break;
    }
    if (!walk && coreFirstScanPhase() !== 'settled') return this.serveCoreUncached();
    return { timeoutMs: CORE_FIRST_SCAN_TIMEOUT_MS };
  }

  /** What the cache holds for the core (none yet: empty), left invalid so the next read asks again. */
  private serveCoreUncached(): 'served' {
    if (!this.populated) {
      this.populateFromScanResult([]);
      this.unsupported = [];
    }
    this.lastScanTime = 0;
    return 'served';
  }

  /**
   * Pull the engine's wrong-architecture exclusion list and toast NEWLY seen
   * plugins once per session. A plugin excluded in several formats (VST3 +
   * AU) is one user-facing fact, so toasts dedupe by plugin name while the
   * list keeps every entry. Never throws — purely additive diagnostics.
   */
  private async refreshUnsupported(): Promise<void> {
    try {
      const engine = await getSharedEngine();
      const result = await engine.getUnsupportedPlugins();
      this.unsupported = result.ok && Array.isArray(result.data) ? result.data : [];

      const freshByName = new Map<string, UnsupportedPluginDescriptor>();
      for (const u of this.unsupported) {
        const key = u.name.trim().toLowerCase();
        if (!this.toastedUnsupportedKeys.has(key) && !freshByName.has(key)) {
          freshByName.set(key, u);
        }
      }
      if (freshByName.size === 0) return;

      // Dynamic import: keeps this service importable in tests without electron.
      const { toast } = await import('../toast-helper');
      for (const [key, u] of freshByName) {
        this.toastedUnsupportedKeys.add(key);
        toast.warning(`${u.name} can't be used`, `${u.name} is ${u.reason}`, 12000);
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn('[PluginScanCache] Unsupported-plugin check failed:', msg);
    }
  }

  private toInstrumentDescriptor(d: EnginePluginDescriptor): InstrumentDescriptor {
    const typeMap: Record<string, InstrumentDescriptor['type']> = {
      vst3: 'vst3',
      vst: 'vst',
      au: 'au',
      internal: 'internal',
    };
    return {
      pluginId: d.pluginId,
      name: d.name,
      manufacturer: d.manufacturer,
      type: typeMap[d.type.toLowerCase()] ?? 'vst3',
      category: d.category,
      version: d.version ?? '',
    };
  }
}

/** Singleton instance */
export const pluginScanCache = new PluginScanCacheServiceImpl();

/** Export the class for testing */
export { PluginScanCacheServiceImpl };
