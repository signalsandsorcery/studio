/**
 * Engine capability flags (S-481, doc 12 §1.4).
 *
 * After connect the app knows up front which feature families the running engine serves, instead of meeting a
 * METHOD_NOT_FOUND halfway through a flow:
 *
 *   - the core answers `system.methods` → `{methods: string[], early: string[]}` (S-469 C-4). A method listed in
 *     `early` answers before the core really does the work (T1 ruling 2), so it counts as ABSENT;
 *   - before the first start's read, the state is a static "all" set (the module default; S-880 P10b: it no longer
 *     names the retired C++ engine, which was the only engine that used it after a start).
 *
 * Every UI surface and tool family hangs off one flag (S2+ wire them; S1 gates `plugin.scan` after connect). The
 * renderer reads them on `engine:capabilities`; main reads `getEngineCapabilities()` / `hasEngineCapability()`.
 * Pure state + pure derivation; AudioEngineManager sets them on every start.
 */

import type { EngineKind } from './engine-profile';

export const ENGINE_CAPABILITY_FLAGS = [
  'pluginHosting',
  'pluginScan',
  'freeze',
  'sceneRender',
  'arrangement',
  'loopB',
  'recording',
  'masterMonitor',
  'preview',
  'automation',
] as const;

export type EngineCapabilityFlag = (typeof ENGINE_CAPABILITY_FLAGS)[number];

/**
 * A flag is on when EVERY method it lists is served and not early. The names are the C++ engine's (the core's
 * façade serves the legacy names), as the engine mixins call them.
 */
export const CAPABILITY_METHODS: Readonly<Record<EngineCapabilityFlag, readonly string[]>> = {
  pluginHosting: ['plugin.load', 'plugin.remove', 'plugin.getState', 'plugin.setState'],
  pluginScan: ['plugin.scan'],
  freeze: ['track.setSoundChainEnabled', 'scene.renderOnly'],
  sceneRender: ['scene.renderOnly'],
  // S-912: the core's document methods (ADR 0008 D3 dropped the C++ plan's build/patch by design, so listing them kept
  // this flag "off" on every core and the boot log read "off: arrangement" while the arrangement was served).
  arrangement: ['arrangement.getDoc', 'arrangement.applyOps', 'arrangement.play', 'arrangement.getState'],
  loopB: ['performanceDeck.loadScene', 'performanceDeck.queueLoop'],
  recording: ['audio.startRecording', 'audio.stopRecording'],
  masterMonitor: ['masterMonitor.getStatus', 'masterMonitor.loadFx'],
  preview: ['preview.loadFile', 'preview.play', 'preview.stop'],
  automation: ['track.setVolumeAutomation'],
};

export type EngineCapabilityFlags = Record<EngineCapabilityFlag, boolean>;

export interface EngineCapabilities {
  kind: EngineKind;
  /** where the flags came from: the static default set, the core's own list, or nothing usable (all off) */
  source: 'static-all' | 'system.methods' | 'unavailable';
  flags: EngineCapabilityFlags;
  /** the served set (core only; null for the static set) */
  methods: string[] | null;
  /** the served methods whose answer is early (core only) */
  early: string[];
  /** S-481 N6: why the flags are degraded (e.g. the core could not list its methods); shown on engine:capabilities */
  reason?: string;
}

function flagsWith(value: boolean): EngineCapabilityFlags {
  const flags = {} as EngineCapabilityFlags;
  for (const f of ENGINE_CAPABILITY_FLAGS) flags[f] = value;
  return flags;
}

/** Everything on: the module default before the first start reads the core's own list. */
export function allCapabilities(kind: EngineKind = 'core'): EngineCapabilities {
  return { kind, source: 'static-all', flags: flagsWith(true), methods: null, early: [] };
}

/** An engine that could not say what it serves: everything off (the conservative reading). */
export function noCapabilities(kind: EngineKind): EngineCapabilities {
  return { kind, source: 'unavailable', flags: flagsWith(false), methods: [], early: [] };
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

/**
 * Pure: the flags from a `system.methods` reply, or null when the reply is not that shape (`methods` must be a
 * string array; `early`, when present, too).
 */
export function capabilitiesFromMethods(reply: unknown, kind: EngineKind = 'core'): EngineCapabilities | null {
  if (typeof reply !== 'object' || reply === null) return null;
  const r = reply as { methods?: unknown; early?: unknown };
  if (!isStringArray(r.methods)) return null;
  if (r.early !== undefined && !isStringArray(r.early)) return null;
  const early = r.early ?? [];
  const served = new Set(r.methods);
  const earlySet = new Set(early);
  const usable = (m: string): boolean => served.has(m) && !earlySet.has(m);
  const flags = {} as EngineCapabilityFlags;
  for (const f of ENGINE_CAPABILITY_FLAGS) flags[f] = CAPABILITY_METHODS[f].every(usable);
  // The core marks the output's effects early whether or not a plugin host runs, and serves them with one. It marks
  // `plugin.scan` early only without a host, so that is the sign to read.
  flags.masterMonitor ||= CAPABILITY_METHODS.masterMonitor.every((m) => served.has(m)) && usable('plugin.scan');
  return { kind, source: 'system.methods', flags, methods: [...r.methods].sort(), early: [...early].sort() };
}

let current: EngineCapabilities = allCapabilities();
/** Local handshake identity association, never included in the renderer/wire capability shape. */
let currentSession: object | null = null;
export function getEngineCapabilitiesSession(): object | null { return currentSession; }

export function getEngineCapabilities(): EngineCapabilities {
  return current;
}

export function hasEngineCapability(flag: EngineCapabilityFlag): boolean {
  return current.flags[flag];
}

export function setEngineCapabilities(caps: EngineCapabilities, session?: object | null): void {
  current = caps;
  currentSession = caps.kind === 'core' && caps.source === 'system.methods' ? session ?? null : null;
  if (caps.source !== 'static-all') {
    const off = ENGINE_CAPABILITY_FLAGS.filter((f) => !caps.flags[f]);
    console.log(
      `[EngineCapabilities] ${caps.kind} (${caps.source}): ${caps.methods?.length ?? 0} methods, ${caps.early.length} early; off: ${
        off.length ? off.join(', ') : 'none'
      }`
    );
  }
}

/** Back to the module default (tests). */
export function resetEngineCapabilities(): void {
  current = allCapabilities();
  currentSession = null;
}
