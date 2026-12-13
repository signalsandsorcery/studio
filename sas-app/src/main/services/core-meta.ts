/**
 * S-496 (L5 slice S6, ADR 0006 D23): `meta` on a project of the engine core: small, user-meaningful values the core
 * never reads (a scene's colour and genre, a track's colour, lock and generation fields, an audio clip's cue points).
 * Pure: no I/O.
 *
 * Wire (`meta.patch {target: {kind: "project"|"scene"|"track"|"audioClip", id?}, set, remove, group?}`, an intent):
 *   - keys are `app.<name>` or `plugin.<pluginId>.<name>`; `<name>` `[A-Za-z0-9_-]{1,64}`; `<pluginId>`
 *     `[A-Za-z0-9@/._:+-]{1,121}`, never `app` nor `sas:*` (any case); a key is ASCII and at most 193 bytes;
 *   - a value is never `null` at its top (an absent key is the only "unset"; nested `null` is fine), nests at most 8
 *     levels and is at most 1 KiB compact; an integer is |n| <= 2^53 - 1, a non-integer 1e-6 <= |x| < 1e15 (or 0);
 *   - 4 KiB an entity, 1 MiB a project: `MODEL_LIMIT_EXCEEDED {kind: "meta"}`;
 *   - a key in both `set` and `remove` is `INVALID_PARAMS`; a same-value patch is `{changed: false}`.
 * Only the core computes canonical bytes; the sizes here are the app's own estimate (JSON.stringify, UTF-8 bytes),
 * used to refuse up front what the core certainly refuses, never to decide what it accepts.
 *
 * The registry (D23's initial table; the app owns it): what each app field is called in `meta`. Prompts and other
 * long text are entity data (D27), never meta; runtime status (generation status, errors) is never carried.
 */

export type MetaTargetKind = 'project' | 'scene' | 'track' | 'audioClip';

export interface MetaTarget {
  kind: MetaTargetKind;
  /** Absent for the project. */
  id?: string;
}

/** D23's initial registry, by entity: the app field -> the meta key. */
export const META_REGISTRY = {
  // S-643: the staged mastering config (SceneRenderConfig verbatim; undoable, declared `render-config-undoable`)
  scene: {
    color: 'app.color',
    genre: 'app.genre',
    extracted: 'app.extracted',
    renderConfig: 'app.renderConfig',
    /**
     * S-677 (S-573's ask; a core bus has no meta): each panel bus's Duck knobs the onsets came from, by bus id:
     * `{<busId>: {source?, length?, literalOnsets?}}`. `literalOnsets: true` marks a Duck the copy converter carried with
     * v1's onsets as they are: nothing re-derives them until the Duck is set again (D-452, v1-heard truth).
     */
    busDuck: 'app.busDuck',
  },
  track: {
    /** mgmt ruling (S-497): the panel that owns a core track is `meta['app.owner'] = pluginId`. */
    owner: 'app.owner',
    color: 'app.color',
    locked: 'app.locked',
    layerFamily: 'app.layerFamily',
    seed: 'app.seed',
    generationVersion: 'app.generationVersion',
    contentType: 'app.contentType',
    transitionLayer: 'app.transitionLayer',
    sourceScene: 'app.sourceScene',
    importedFrom: 'app.importedFrom',
    /**
     * Plugin hosting on core projects (core-plugin-hosting.ts): what the app loaded into each slot, `{<slotId>:
     * {pluginId, name}}` (the legacy `tracks.instrument_plugin_id` / `instrument_name` columns). The document's
     * External slot holds only the VST3 class id (ADR 0006 D15), which names no plugin the scan list knows. A record
     * counts only while its slot is in the chain.
     */
    plugins: 'app.plugins',
    /** S-565 G6: the panel's role (`setTrackRole`; the core has no role intent after `track.insert`). */
    role: 'app.role',
    /**
     * S-577: a sample (loop) track's library sample, `{sampleId, filename}` (the legacy `sample_tracks.sample_id`
     * column's home): the loops panel's list and info read it; the audio itself is the track's audio clip.
     */
    sample: 'app.sample',
  },
  audioClip: { cuePoints: 'app.cuePoints', description: 'app.description' },
  project: {},
} as const;

/**
 * S-507 (D-378, engine `bfc3c6f`): meta keys the CORE writes and owns. The app never writes nor clears them (the core
 * refuses them from every `intent.submit` anyway); a patch naming one is refused here before anything is sent.
 *   - `app.sasDeckClone` (Scene.meta): on a performance-deck clone, the uuid of the scene it was cloned from. Mix
 *     changes on a clone's tracks are logged with actor `core:deck` (off-stack: no undo step) whatever actor the app
 *     sent, so IntentLog rows are linked by `coreSeqs`, never by actor equality.
 *   - S-516 (core `l2-package` 7a2b00e, `DECK_CORE_META`): `app.sasDeckCloneRestore` (Scene.meta, on a clone: the
 *     source scene's and tracks' mute/solo the deck's end puts back, `{"<uuid>": {muted?, soloed?}}`) and
 *     `app.sasDeckCloneConverted` (Scene.meta, on a clone an arrangement used, which the core kept as a user scene:
 *     the source's uuid; a `deck.deleteClone` of it is refused `CLONE_CONVERTED`).
 */
export const CORE_RESERVED_META_KEYS: readonly string[] = ['app.sasDeckClone', 'app.sasDeckCloneRestore', 'app.sasDeckCloneConverted', 'app.sasLaneDerived', 'app.altGroup'];

/**
 * S-674 part A (core l2-package cfab5d65, `CORE_RESERVED_REMOVABLE`): reserved keys a client may still REMOVE, never set.
 * `app.altGroup` is the meta form the first S-639 B7 build wrote; a track's alternative group is the typed
 * `altGroupId` / `altOrder` pair now (core-alt-groups.ts), and removing the retired key is the only way to clean a lab
 * package that carries it (D-499).
 */
export const CORE_RESERVED_REMOVABLE_META_KEYS: readonly string[] = ['app.altGroup'];

/**
 * S-602 (S-599 D33(g), core l2-package 280f148+): Track.meta `app.sasLaneDerived: true` marks a volume lane last
 * written by a derived write (Animate's fades). The core alone sets it (a derived write of a non-empty lane) and clears
 * it (a derived write of an empty lane, any user write that changes the lane), in the same line as the lane; a derived
 * write onto a non-empty lane without it is refused `DERIVED_LANE_OWNED` (the user drew that lane).
 */
export const CORE_LANE_DERIVED_META_KEY = 'app.sasLaneDerived';

export function isCoreReservedMetaKey(key: string): boolean {
  return CORE_RESERVED_META_KEYS.includes(key);
}

const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const PLUGIN_ID = /^[A-Za-z0-9@/._:+-]{1,121}$/;
export const META_KEY_MAX_BYTES = 193;
export const META_VALUE_MAX_BYTES = 1024;
export const META_ENTITY_MAX_BYTES = 4096;
const DEPTH_MAX = 8;

export type MetaCheck = { ok: true } | { ok: false; error: string; pointer: string };

/** D23 key grammar (split at the first and the last `.`). */
export function checkMetaKey(key: string): MetaCheck {
  // eslint-disable-next-line no-control-regex
  if (!/^[\x21-\x7e]+$/.test(key) || key.length > META_KEY_MAX_BYTES) return { ok: false, error: `meta key '${key}' is not 1-193 ASCII bytes`, pointer: '' };
  const first = key.indexOf('.');
  const last = key.lastIndexOf('.');
  if (first < 0) return { ok: false, error: `meta key '${key}' needs a namespace (app.<name> or plugin.<id>.<name>)`, pointer: '' };
  const ns = key.slice(0, first);
  const name = key.slice(last + 1);
  if (!NAME.test(name)) return { ok: false, error: `meta key '${key}': the name must be [A-Za-z0-9_-]{1,64}`, pointer: '' };
  if (ns === 'app') {
    if (first !== last) return { ok: false, error: `meta key '${key}': an app key is app.<name>`, pointer: '' };
    return { ok: true };
  }
  if (ns === 'plugin') {
    const id = key.slice(first + 1, last);
    if (first === last || !PLUGIN_ID.test(id)) return { ok: false, error: `meta key '${key}': the plugin id must be [A-Za-z0-9@/._:+-]{1,121}`, pointer: '' };
    const lower = id.toLowerCase();
    if (lower === 'app' || lower.startsWith('sas:')) return { ok: false, error: `meta key '${key}': '${id}' is a reserved id`, pointer: '' };
    return { ok: true };
  }
  return { ok: false, error: `meta key '${key}': the namespace is app or plugin`, pointer: '' };
}

function checkNumber(n: number, pointer: string): MetaCheck {
  if (!Number.isFinite(n)) return { ok: false, error: `${pointer || '/'}: not a finite number`, pointer };
  if (Number.isInteger(n)) {
    return Math.abs(n) <= Number.MAX_SAFE_INTEGER ? { ok: true } : { ok: false, error: `${pointer || '/'}: an integer must be within 2^53 - 1`, pointer };
  }
  const a = Math.abs(n);
  return a >= 1e-6 && a < 1e15 ? { ok: true } : { ok: false, error: `${pointer || '/'}: a non-integer must satisfy 1e-6 <= |x| < 1e15`, pointer };
}

function checkDeep(v: unknown, pointer: string, depth: number): MetaCheck {
  if (depth > DEPTH_MAX) return { ok: false, error: `${pointer}: nests deeper than ${DEPTH_MAX} levels`, pointer };
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return { ok: true };
  if (typeof v === 'number') return checkNumber(v, pointer);
  if (Array.isArray(v)) {
    for (const [i, x] of v.entries()) {
      const r = checkDeep(x, `${pointer}/${i}`, depth + 1);
      if (!r.ok) return r;
    }
    return { ok: true };
  }
  if (typeof v === 'object') {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const r = checkDeep(x, `${pointer}/${k.replace(/~/g, '~0').replace(/\//g, '~1')}`, depth + 1);
      if (!r.ok) return r;
    }
    return { ok: true };
  }
  return { ok: false, error: `${pointer}: not a JSON value`, pointer };
}

/** The app's estimate of a value's compact size (UTF-8 bytes of JSON.stringify). */
export function metaValueBytes(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v) ?? '', 'utf8');
}

/** D23 value rules (top-level null refused; depth, numbers, the 1 KiB estimate). */
export function checkMetaValue(key: string, v: unknown): MetaCheck {
  const pointer = `/set/${key}`;
  if (v === null || v === undefined) return { ok: false, error: `meta '${key}': null is not a value (remove the key instead)`, pointer };
  const deep = checkDeep(v, pointer, 1);
  if (!deep.ok) return deep;
  if (metaValueBytes(v) > META_VALUE_MAX_BYTES) return { ok: false, error: `meta '${key}' is over 1 KiB`, pointer };
  return { ok: true };
}

export interface MetaPatch {
  target: MetaTarget;
  set: Record<string, unknown>;
  remove: string[];
}

/**
 * A checked `meta.patch` intent, or the refusal. `set` keys whose value is `undefined` are ignored; a `null` value
 * means "remove the key" (the app's columns are nullable; the core has no null meta value), so callers can pass a
 * column straight through.
 */
export function metaPatchIntent(target: MetaTarget, set: Record<string, unknown>, remove: readonly string[] = []):
  | { ok: true; intent: { command: 'meta.patch'; params: Record<string, unknown> }; patch: MetaPatch }
  | { ok: false; error: string; pointer: string } {
  if (target.kind !== 'project' && (typeof target.id !== 'string' || target.id === '')) {
    return { ok: false, error: `a ${target.kind} meta patch needs the ${target.kind}'s id`, pointer: '/target/id' };
  }
  const setOut: Record<string, unknown> = {};
  const removeOut = new Set<string>();
  for (const k of remove) {
    const c = checkMetaKey(k);
    if (!c.ok) return { ok: false, error: c.error, pointer: '/remove' };
    if (isCoreReservedMetaKey(k) && !CORE_RESERVED_REMOVABLE_META_KEYS.includes(k)) return { ok: false, error: `meta '${k}' is written by the engine only; the app never clears it`, pointer: '/remove' };
    removeOut.add(k);
  }
  for (const [k, v] of Object.entries(set)) {
    if (v === undefined) continue;
    const c = checkMetaKey(k);
    if (!c.ok) return { ok: false, error: c.error, pointer: `/set/${k}` };
    if (isCoreReservedMetaKey(k)) return { ok: false, error: `meta '${k}' is written by the engine only; the app never writes or clears it`, pointer: `/set/${k}` };
    if (v === null) {
      removeOut.add(k);
      continue;
    }
    if (removeOut.has(k)) return { ok: false, error: `meta '${k}' is both set and removed`, pointer: `/set/${k}` };
    const vc = checkMetaValue(k, v);
    if (!vc.ok) return vc;
    setOut[k] = v;
  }
  const total = Object.values(setOut).reduce<number>((n, v) => n + metaValueBytes(v), 0);
  if (total > META_ENTITY_MAX_BYTES) return { ok: false, error: `the patch is over the 4 KiB an entity holds`, pointer: '/set' };
  const t: Record<string, unknown> = target.kind === 'project' ? { kind: 'project' } : { kind: target.kind, id: target.id };
  const patch: MetaPatch = { target, set: setOut, remove: [...removeOut] };
  return { ok: true, intent: { command: 'meta.patch', params: { target: t, set: setOut, remove: patch.remove } }, patch };
}

/** True when the patch changes nothing against `current` (the core answers `{changed: false}`; the app sends nothing). */
export function metaPatchIsNoop(current: Record<string, unknown>, patch: MetaPatch): boolean {
  for (const [k, v] of Object.entries(patch.set)) if (JSON.stringify(current[k]) !== JSON.stringify(v)) return false;
  for (const k of patch.remove) if (k in current) return false;
  return true;
}

/**
 * D23 *Caps*: a batch refused for meta (`MODEL_LIMIT_EXCEEDED {kind: "meta"}`) is resubmitted without its
 * `meta.patch` members; the dropped keys are reported, the musical members are never dropped.
 */
export function isMetaLimit(failure: { errorCode: string; details?: unknown }): boolean {
  if (failure.errorCode !== 'MODEL_LIMIT_EXCEEDED') return false;
  const d = failure.details;
  return typeof d === 'object' && d !== null && (d as Record<string, unknown>).kind === 'meta';
}

export function withoutMeta<T extends { command: string; params: Record<string, unknown> }>(intents: readonly T[]): { kept: T[]; droppedKeys: string[] } {
  const kept: T[] = [];
  const droppedKeys: string[] = [];
  for (const i of intents) {
    if (i.command === 'meta.patch') {
      const set = i.params.set;
      if (typeof set === 'object' && set !== null) droppedKeys.push(...Object.keys(set as Record<string, unknown>));
      continue;
    }
    kept.push(i);
  }
  return { kept, droppedKeys };
}

/**
 * mgmt ruling (S-497 Q1): a panel owns a core track whose `meta['app.owner']` is its plugin id. The read is S5's
 * (`core-host-methods.ts` `coreTrackOwner`); this is the write, sent when a panel creates a track (after core B4
 * serves createTrack): one `meta.patch`, batched with the track's insert so one undo reverts both.
 */
export function trackOwnerIntent(trackId: string, pluginId: string | null):
  | { ok: true; intent: { command: 'meta.patch'; params: Record<string, unknown> } }
  | { ok: false; error: string } {
  const r = metaPatchIntent({ kind: 'track', id: trackId }, { [META_REGISTRY.track.owner]: pluginId });
  return r.ok ? { ok: true, intent: r.intent } : { ok: false, error: r.error };
}

/**
 * S-565 G6: a core track's role: the panel's `meta['app.role']` (setTrackRole; the core has no role intent after
 * `track.insert`), else the role its insert named. Every core-path reader of a track's role takes it from here.
 * (`app.layerFamily`, written beside it, has no reader on core projects yet.)
 */
export function coreTrackRole(track: { role: string | null; meta: Record<string, unknown> }): string | null {
  const v = track.meta[META_REGISTRY.track.role];
  return typeof v === 'string' && v.length > 0 ? v : track.role;
}

/** S-658 follow-up: the scene's colour (`meta['app.color']`), or null. */
export function coreSceneColor(scene: { meta: Record<string, unknown> }): string | null {
  const c = scene.meta[META_REGISTRY.scene.color];
  return typeof c === 'string' && c !== '' ? c : null;
}

/** The scene's genre (`meta['app.genre']`), or null. S5's `coreMusicalContextFor` can read it from here (one reader). */
export function coreSceneGenre(scene: { meta: Record<string, unknown> }): string | null {
  const g = scene.meta[META_REGISTRY.scene.genre];
  return typeof g === 'string' && g !== '' ? g : null;
}
