/**
 * S-533 (+ the S-530 plugin notices): what the user sees when a project of the engine core plays something other than
 * its document says, live or in a render. Steve's rulings, in the words shown:
 *   - D-425: a plugin the core can't find or load plays as live plays it (its pass-through: bypassed) and the render
 *     NAMES it. Live: `event.projectNotice {kind: "pluginNotResolved", slotId, ownerId, code, reason}` (core `b4-core`
 *     74270fb, live_chains.rs `notice`, once per slot and code); a render: `pluginNotices: [{slotId, ownerId, code,
 *     reason}]` on the `scene.renderOnly` reply (render.rs `Outcome.plugin_notices`, bounce.rs), absent when empty.
 *     `code` is the scan-record lookup's (scan_record/resolve.rs): `scanRecordAbsent`, `scanRecordInvalid`,
 *     `notInScanRecord`, `ambiguous`.
 *   - D-434: a plugin whose saved state can't be read stays silent with a notice naming it:
 *     `pluginStateUnreadable {slotId, ownerId, reason}` (live_chains.rs `on_read_failed`, once per slot; the core keeps
 *     retrying and never loads it with another state).
 *   - ADR 0005 amendment (e) rev 3 (written on `b4-core`, not emitted by any core yet): `pluginStateTooLarge {slotId,
 *     bytes}` (a state over the 64 MiB cap is never captured; the slot keeps its stored state) and `pluginStateLost
 *     {slotId}` (an editor edit since the last capture is lost). Shown in the same way when they arrive.
 *   - S-675 (ADR 0005, the S-669 review of 398481bc; core branch `codex/s669-checkpoints`, not yet on l2-package): a
 *     live chain whose load cannot even be queued (an exhausted attempt counter or an invalid slot bitmap, never
 *     expected) stays wanted and silent, named once by `pluginChainLoadUnavailable {slotId, ownerId}` (live_chains.rs,
 *     its first slot). Held like `pluginStateUnreadable` until a `pluginResolved`, the slot leaves, or the project closes.
 *   - D-420 / S-514: a sampler zone over the wire budget, or whose memory macOS refused, is silent live and full in
 *     renders: `zoneOverBudget {reason: "budget" | "refused", zones: [{trackId, slotId, sample, reason}],
 *     unwiredBytes, budget}` (core `s514-zones` 639f2b1, play.rs), once per change of the set; an empty set when
 *     every zone plays again.
 *   - S-541 (core `e-capture` 40557c5+): `pluginResolved {slotId, code}` says one held notice is no longer true (a
 *     slot may hold two, so `code` names which: `pluginStateUnreadable`, or the scan code of a `pluginNotResolved`;
 *     live_chains.rs `resolved_notices`): the matching issue is dropped, nothing is told. A `pluginResolved` with no
 *     `code` (the earlier `{slotId}`) drops every issue of the slot. `pluginStateLost {slotId, reason}` (E9 (d),
 *     plugin_capture.rs `state_lost`) is a one-off toast naming the plugin and the track.
 *   - S-563 (the D-468 edge app:core-notices <- core:notices, core `l2-package` 2d1245d): the store's notices
 *     (play.rs `notice_json`: `blobCorrupt`, `audioUnavailable`, `audioUndecodable`, `zoneTooLarge`, `audioOverBudget`,
 *     `mlockRefused`, `nonFiniteSamples`, `audioCollecting`, `audioCollected`), the compile's (`compileFailed`,
 *     `publishFailed` `{errorCode, why}` once per distinct error; `notCompiled {items}` once per new item) and the
 *     live chains' `pluginChainRebuildFailed {ownerId, slotIds, reason}` (resolved by `pluginResolved {code}`). A file
 *     that stays silent is counted in ONE issue per kind (damaged, unreadable, undecodable, too large), as are the
 *     noisy aggregates (over budget, mlock refused, non-finite samples): each told when it first appears and then kept
 *     current without telling again (red team (1): 40 clips on an unplugged drive are one toast and one header line).
 *   - S-563, the ENGINE's notices ({@link ENGINE_NOTICE_KINDS}: not about the open project, so shown with none open):
 *     `fdLimitLow`, `deviceRefused` / `deviceLost` (play.rs `device_notice`: the core then plays on its silent dummy
 *     device), `memoryPressure`, a store that could not start (`audioUnavailable {why}`, no sha), and the recording's
 *     recovery and finalize notices (recording.rs). Told once per engine run per key ({@link engineNoticeKey}), and
 *     `memoryPressure` at most once per {@link ENGINE_NOTICE_COOLDOWN_MS}.
 *   - S-719 (core `l2-package` 2295b26e, S-717): the arrangement does not host its buses' user effects yet; each cue
 *     raises `notCompiled {items: [{what: "arrangementBusFx", busKey, fxIndex, slotId, pluginId, kind, reason}]}`
 *     (arr_play.rs `flag_not_compiled`: each enabled effect once while it stays in the cue, again after it left and
 *     came back). They are ONE held issue ({@link ARRANGEMENT_BUS_FX_ISSUE_KEY}) naming each effect and its bus, told
 *     when it first appears and then kept current; an effect removed or disabled in the document leaves it.
 *   - S-761 (core `l2-package` 980bda46, S-716: the arrangement hosts its buses' External effects live): two one-off
 *     events ({@link PLAYBACK_EVENT_KINDS}): nothing held, never kept among the project's notices (a burst of 64 would
 *     evict its refusals), one toast per kind per burst ({@link playbackEventsBanner}), the last burst per kind
 *     readable headless (project_get_status `playbackEvents`, D-499):
 *       - `busFxEditDropped {slotId, kept: "composition" | "arrangement"}` (plugin_capture.rs `one_instance_per_slot`,
 *         S-716 ruling A2): the same bus effect was edited in both of its instances (the scenes' and the
 *         arrangement's own) in one burst; the side that owns the output won (the scenes' also when nothing plays),
 *         the other edit was dropped (that instance then takes the winner's state);
 *       - `arrangementBusFxLoading {items: [{what: "arrangementBusFx", slotId}]}` (arr_play.rs, a held play past its
 *         8 s bound): the arrangement plays while those bus chains still load, their buses silent until ready. The
 *         core sends no "ready" notice, so it is an event, not a held issue.
 *   - S-821 (core `l2-package` aaa830a2, S-796 D9 and S-799 R5):
 *       - `notCompiled` item `{what: "clipsDropped", slotId, trackId, count, reason}` (play.rs, ext_plugins.rs
 *         `clips_unheard`): an ADVISORY, never a refusal. The track's first plugin is an enabled External with no audio
 *         input and no dry path, so the track's audio clips feed nothing and are not heard, live and in renders, as in
 *         C++. Its old meaning (S-805: any External head dropped the clips) is retired. It is a held issue per slot
 *         ({@link CLIPS_UNHEARD_KIND}), so project_get_status `playback.issues` reads it (D-499); the core sends no
 *         "heard again" notice, so the app drops it when the document no longer has that slot enabled at the head of
 *         that track with audio clips (an instrument's dry mix turned up is not seen: the issue then stays until the
 *         project reopens).
 *       - a render's `pluginNotices` gain two codes besides the scan codes: `builtinNotRendered` (bounce.rs R5
 *         `Approximate`: a legacy-engine built-in such as a reverb, delay, chorus, phaser or 4-band EQ, rendered as a
 *         pass-through) and `clipsDropped` (render_job.rs, the same advisory as live). Neither refuses the render;
 *         {@link renderPluginWarnings} names each in its own words.
 *   - D-418: projects of the legacy engine: nothing changes; only the core sends these kinds.
 *
 *   - `pluginChainLoadUnavailable` with `code: "tooManyPluginTracks"` (Windows only: the plugin host has a limited
 *     number of places for live tracks, all scenes counted): the track is silent until a place is free, then `pluginResolved`. ONE held issue
 *     ({@link TOO_MANY_PLUGIN_TRACKS_KEY}) counts them.
 *   - `audioNearLimit` with `code: "manyPluginTracks"`: waking the plugin tracks takes a large part of the audio time, so
 *     the sound may break up. The engine says it once per project; an event, nothing held.
 *
 * The live kinds are kept as the project's current playback issues (one per slot and kind, one for the zones): a
 * notice equal to the one held is not told again, a changed one is, and an issue is dropped when it is resolved (the
 * zones: the core's next set; a plugin: its slot is no longer in the document, or the project closes).
 *
 * Pure: no I/O. Names come from the document the app holds ({@link noticeNamesOf}).
 */

import type { CoreBus, CoreProjectModel, CoreScene, CoreSlot } from './core-document';
import type { CoreProjectNotice } from './core-project-state';
import type { CoreProjectBanner } from './core-project-notices';
import { panelBusLabel, pluginIdOfBusKey } from '../../shared/utils/panel-bus-label';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import * as fs from 'fs';
import { SYSTEM_WORDS } from '../../shared/system-words';
import { lastPathPart } from '../../shared/path-name';
import { isOpaqueDeviceId } from '../../shared/constants/audio-buffer';

/** E12 (Steve, D-861): the memory-lock limit the Linux .deb's install writes for the audio group. */
export const LINUX_INSTALLED_LIMITS = '/etc/security/limits.d/95-signals-and-sorcery.conf';

/**
 * How to raise a low memory-lock limit. Where the .deb installed its limit for the audio group, the fix is a new login
 * (the limit applies to sessions started after it, for audio group members); otherwise the engine's own advice
 * (`howToRaise`), which is what an AppImage or a container gets. Exported for tests.
 */
export function memlockFix(howToRaise: string | null, platform: NodeJS.Platform = process.platform,
  installed: (path: string) => boolean = fs.existsSync): string | null {
  if (platform === 'linux' && installed(LINUX_INSTALLED_LIMITS)) {
    return 'log out and back in once (the installer lets the audio group keep samples in memory; if you are not in ' +
      'the audio group yet, first run: sudo usermod -aG audio $USER)';
  }
  return howToRaise;
}

/** S-563: the store's, the compile's and the live chains' kinds this module shows for the open project. */
export const RUNTIME_NOTICE_KINDS: ReadonlySet<string> = new Set([
  'blobCorrupt',
  'audioUnavailable',
  'audioUndecodable',
  'zoneTooLarge',
  'audioOverBudget',
  'mlockRefused',
  'nonFiniteSamples',
  'audioCollecting',
  'audioCollected',
  'compileFailed',
  'publishFailed',
  'notCompiled',
  'pluginChainRebuildFailed',
]);

/** The `event.projectNotice` kinds this module shows (the session routes them here). */
export const PLAYBACK_NOTICE_KINDS: ReadonlySet<string> = new Set([
  'clipsUnheard',
  'pluginNotice',
  'pluginNotResolved',
  'pluginStateUnreadable',
  'pluginStateTooLarge',
  'pluginStateLost',
  'pluginChainLoadUnavailable',
  'zoneOverBudget',
  'pluginResolved',
  'busFxEditDropped',
  'arrangementBusFxLoading',
  'audioNearLimit',
  ...RUNTIME_NOTICE_KINDS,
]);

/**
 * S-761: the playback kinds that are one-off events (told once, nothing held), so a headless read shows their words on
 * the notice itself ({@link playbackEventBanner}; project_get_status's `notices[].banner`).
 */
export const PLAYBACK_EVENT_KINDS: ReadonlySet<string> = new Set(['busFxEditDropped', 'arrangementBusFxLoading', 'audioNearLimit']);

/** The key of the zones' one issue. */
export const ZONES_ISSUE_KEY = 'zoneOverBudget';

/** One thing that plays differently from the document now (shown until resolved). */
export interface CorePlaybackIssue {
  /** `zoneOverBudget`, or `<kind>:<slotId>`. */
  key: string;
  kind: string;
  /** The slots it names: a plugin issue is resolved once none of them is in the document. */
  slotIds: string[];
  banner: CoreProjectBanner;
  /** What the track's own row says, when the issue is one plug-in's. */
  row?: { title: string; message: string };
  /** S-541: a `pluginNotResolved` issue's scan code (what a `pluginResolved {code}` names). */
  code?: string;
  /** S-563: the files an aggregate issue counts (`nonFiniteSamples`, `mlockRefused`), by content hash. */
  shas?: string[];
  /** S-563: `nonFiniteSamples`: the samples silenced so far. */
  total?: number;
  /** S-563: `audioCollecting`: the file's name as told, for the "copied" toast. */
  file?: string;
  /** S-563 red team (1): a per-file aggregate's named files (hash-named ones only counted), in arrival order. */
  files?: string[];
  /** S-719: the arrangement bus effects' issue: each effect the arrangement does not play, in arrival order. */
  busFx?: ArrangementBusFxRef[];
  /** S-821: a {@link CLIPS_UNHEARD_KIND} issue's track (its head slot is `slotIds[0]`). */
  trackId?: string;
}

/** A slot as the user knows it: the plugin's name and where it sits. */
export interface CoreNoticeSlot {
  /** The slot's display name (`TAL-BassLine-101`, `Reverb`, `Sampler`); empty when nothing names it. */
  plugin: string;
  /** The slot's type (`external`, `sampler`, ...). */
  type: string;
  /** Where it sits, ready for a sentence: `"Bass"` (a track) or `the drum bus in "Verse"`; null when unknown. */
  owner: string | null;
  /** It makes the track's sound: without it the track is silent, while an effect lets the sound through. */
  instrument?: boolean;
}

/** Names from the held document. */
export interface CoreNoticeNames {
  /** A track's name, or null. */
  track(trackId: string): string | null;
  slot(slotId: string): CoreNoticeSlot | null;
  /** S-719: whether the slot is enabled (null: not in the document; absent: not known). */
  enabled?(slotId: string): boolean | null;
  /**
   * S-821: the track's first plugin when it is enabled and the track holds audio clips (what D9's advisory names),
   * else null; absent: not known.
   */
  audioHead?(trackId: string): string | null;
}

/** A bus as the musician knows it: by the panel whose tracks go through it. Its own kind (`midi`, `audio`) names no panel. */
export function busPhrase(scene: Pick<CoreScene, 'tracks'>, bus: Pick<CoreBus, 'id' | 'generatorType'>): string {
  const owner = bus.id ? scene.tracks.find((t) => t.busId === bus.id && str(t.meta?.['app.owner']) !== null)?.meta['app.owner'] : undefined;
  if (typeof owner === 'string') return `the ${panelBusLabel(owner)} bus`;
  return bus.generatorType !== '' ? `the ${bus.generatorType} bus` : 'a bus';
}

/** The names of a document (core-notice-names.ts `coreNoticeNames` gives it the names and which slots are instruments). */
export function noticeNamesOf(model: CoreProjectModel, slotName: (slot: CoreSlot) => string, isInstrument?: (slot: CoreSlot) => boolean): CoreNoticeNames {
  const tracks = new Map<string, string>();
  const slots = new Map<string, CoreNoticeSlot>();
  const enabled = new Map<string, boolean>();
  const heads = new Map<string, string>();
  for (const deck of model.decks) {
    for (const scene of deck.scenes) {
      for (const t of scene.tracks) {
        tracks.set(t.id, t.name);
        const head = t.chain[0];
        if (head && head.enabled && t.audioClips.length > 0) heads.set(t.id, head.id);
        for (const s of t.chain) {
          slots.set(s.id, { plugin: slotName(s), type: s.type, owner: quoted(t.name), ...(isInstrument?.(s) ? { instrument: true } : {}) });
          enabled.set(s.id, s.enabled);
        }
      }
      for (const b of scene.buses) {
        const what = busPhrase(scene, b);
        for (const s of b.chain) {
          slots.set(s.id, { plugin: slotName(s), type: s.type, owner: `${what} in ${quoted(scene.name)}` });
          enabled.set(s.id, s.enabled);
        }
      }
    }
  }
  return {
    track: (id: string): string | null => tracks.get(id) ?? null,
    slot: (id: string): CoreNoticeSlot | null => slots.get(id) ?? null,
    enabled: (id: string): boolean | null => enabled.get(id) ?? null,
    audioHead: (id: string): string | null => heads.get(id) ?? null,
  };
}

function quoted(name: string): string {
  return `"${name}"`;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function megabytes(bytes: unknown): string {
  const n = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : 0;
  // A memory-lock limit can be a container's 64 KB: under a megabyte, in KB rather than "0 MB".
  if (n > 0 && n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${Math.round(n / (1024 * 1024))} MB`;
}

function capital(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** `"TAL-BassLine-101" on "Bass"`, `a plugin on "Bass"` or `a plugin`. */
function slotPhrase(slotId: string | null, ownerId: string | null, names: CoreNoticeNames | null): string {
  const s = slotId && names ? names.slot(slotId) : null;
  const ownerTrack = ownerId && names ? names.track(ownerId) : null;
  const owner = s?.owner ?? (ownerTrack ? quoted(ownerTrack) : null);
  const plugin = s?.plugin ? quoted(s.plugin) : 'a plugin';
  return owner ? `${plugin} on ${owner}` : plugin;
}

/** Why the core could not find the plugin (the scan-record codes), as the middle of a sentence. */
function unresolvedWhy(code: string | null, reason: string | null): { why: string; cure?: string } {
  switch (code) {
    case 'notInScanRecord':
      return { why: `wasn't found on ${SYSTEM_WORDS.thisComputer}`, cure: 'Install it and start Studio again' };
    case 'scanRecordAbsent':
      return { why: `can't be found yet: plugins haven't been scanned on ${SYSTEM_WORDS.thisComputer}`, cure: 'Start Studio again' };
    case 'scanRecordInvalid':
      return { why: `can't be found: ${SYSTEM_WORDS.thisComputer}'s plugin list can't be read`, cure: 'Start Studio again' };
    case 'ambiguous':
      return { why: 'matches more than one installed copy of the plugin' };
    default:
      return { why: `couldn't be loaded${reason ? ` (${reason})` : ''}` };
  }
}

const isInstrument = (slotId: string | null, names: CoreNoticeNames | null): boolean => slotId !== null && names?.slot(slotId)?.instrument === true;

/** What the track's own row says about a plug-in of its chain that could not be found or loaded. */
function pluginNotResolvedRow(n: CoreProjectNotice, names: CoreNoticeNames | null): { title: string; message: string } {
  const slotId = str(n.slotId);
  const name = slotId ? names?.slot(slotId)?.plugin : undefined;
  return {
    title: pluginNotResolvedBanner(n, names).title,
    message: `${name ? quoted(name) : 'A plugin'} ${unresolvedWhy(str(n.code), str(n.reason)).why}: ${isInstrument(slotId, names) ? 'this track is silent' : 'this track is heard without it'}.`,
  };
}

function pluginNotResolvedBanner(n: CoreProjectNotice, names: CoreNoticeNames | null): CoreProjectBanner {
  const what = capital(slotPhrase(str(n.slotId), str(n.ownerId), names));
  const { why, cure } = unresolvedWhy(str(n.code), str(n.reason));
  const instrument = isInstrument(str(n.slotId), names);
  return {
    severity: 'warning',
    title: str(n.code) === 'notInScanRecord' ? 'Plugin missing' : instrument ? 'Plugin silent' : 'Plugin bypassed',
    message: `${what} ${why}, so ${instrument ? 'its track is silent' : 'it is bypassed: the sound passes through without it'}, live and in renders.${cure ? ` ${cure} to bring it back.` : ''}`,
    sticky: false,
  };
}

function pluginBanner(n: CoreProjectNotice, names: CoreNoticeNames | null): CoreProjectBanner | null {
  const what = slotPhrase(str(n.slotId), str(n.ownerId), names);
  switch (n.kind) {
    case 'pluginNotice':
      return { severity: 'warning', title: 'Plugin advisory', message: pluginAdvisorySentence(str(n.slotId), str(n.ownerId), str(n.code), str(n.reason), names), sticky: false };
    case 'pluginNotResolved':
      return pluginNotResolvedBanner(n, names);
    case 'pluginStateUnreadable':
      return {
        severity: 'warning',
        title: 'Plugin silent',
        message: `${capital(what)} is silent: its saved settings can't be read, so it is not loaded with any others. It keeps trying; the project is not changed.`,
        sticky: false,
      };
    case 'pluginStateTooLarge':
      return {
        severity: 'warning',
        title: 'Plugin settings not saved',
        message: `${capital(what)} holds more settings than a project can save (${megabytes(n.bytes)}), so the project keeps its last saved settings.`,
        sticky: false,
      };
    case 'pluginChainLoadUnavailable':
      return {
        severity: 'warning',
        title: 'Plugin silent',
        message: `${capital(what)} is silent: the engine could not start loading it (an internal error, not the plugin's). Its settings are kept; reopen the project to try again.`,
        sticky: false,
      };
    case 'pluginStateLost':
      return {
        severity: 'warning',
        title: 'Plugin edit lost',
        message: `${capital(what)}: an unsaved change in its window couldn't be kept; it has its last saved settings.`,
        sticky: false,
      };
    default:
      return null;
  }
}

interface ZoneRef {
  trackId: string | null;
  slotId: string | null;
}

function zonesOf(v: unknown): ZoneRef[] {
  if (!Array.isArray(v)) return [];
  const out: ZoneRef[] = [];
  for (const z of v) {
    if (z === null || typeof z !== 'object' || Array.isArray(z)) continue;
    const r = z as Record<string, unknown>;
    out.push({ trackId: str(r.trackId), slotId: str(r.slotId) });
  }
  return out;
}

/** The samplers a zone set names, one phrase each (`"Drums"`), in the core's order, without repeats. */
function samplerOwners(zones: readonly ZoneRef[], names: CoreNoticeNames | null): { owners: string[]; slotIds: string[]; unnamed: number } {
  const seen = new Set<string>();
  const owners: string[] = [];
  const slotIds: string[] = [];
  let unnamed = 0;
  for (const z of zones) {
    const key = z.slotId ?? `track:${z.trackId ?? '?'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (z.slotId) slotIds.push(z.slotId);
    const s = z.slotId && names ? names.slot(z.slotId) : null;
    const track = z.trackId && names ? names.track(z.trackId) : null;
    const owner = s?.owner ?? (track ? quoted(track) : null);
    if (owner && !owners.includes(owner)) owners.push(owner);
    else if (!owner) unnamed += 1;
  }
  return { owners, slotIds, unnamed };
}

function listOf(owners: readonly string[], unnamed: number): string {
  const shown = owners.slice(0, 3);
  const more = owners.length - shown.length + unnamed;
  if (shown.length === 0) return '';
  if (more > 0) return `${shown.join(', ')} and ${more} more`;
  if (shown.length === 1) return shown[0];
  return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

function zoneBanner(n: CoreProjectNotice, zones: readonly ZoneRef[], names: CoreNoticeNames | null): { banner: CoreProjectBanner; slotIds: string[] } {
  const { owners, slotIds, unnamed } = samplerOwners(zones, names);
  const count = owners.length + unnamed;
  const many = count > 1;
  const list = listOf(owners, unnamed);
  const who = list ? `The sampler${many ? 's' : ''} on ${list}` : many ? `${count} samplers` : 'A sampler';
  // D-846: a core that knows the OS refused for its memory-lock limit says how to raise it (`howToRaise`).
  const howToRaise = n.reason === 'refused' ? str(n.howToRaise) : null;
  const limit = num(n.memlockBytes);
  const why =
    n.reason === 'refused'
      ? howToRaise
        ? `the operating system refused the memory to keep ${many ? 'their' : 'its'} samples ready${limit !== null ? ` (its memory-lock limit is ${megabytes(limit)})` : ''}`
        : `macOS refused the memory to keep ${many ? 'their' : 'its'} samples ready`
      : `the project's samples are over the playback memory budget (${megabytes(n.budget)})`;
  const fix = howToRaise ? ` To play ${many ? 'them' : 'it'} live, ${howToRaise}, then quit and reopen ${APP_DISPLAY_NAME}.` : '';
  return {
    banner: {
      severity: 'warning',
      title: 'Some samples are silent',
      message: `${who} won't play live: ${why}. Renders and bounces still include ${many ? 'them' : 'it'}.${fix}`,
      sticky: false,
    },
    slotIds,
  };
}

/** The one held issue of the tracks that are silent because Windows plays only so many plugin tracks at once. */
export const TOO_MANY_PLUGIN_TRACKS_KEY = 'tooManyPluginTracks';

/** The engine's `pluginChainLoadUnavailable {code: "tooManyPluginTracks"}`, one per silent track: one issue counts them. */
function silentTracksIssue(slotIds: string[], names: CoreNoticeNames | null): CorePlaybackIssue {
  const [first, ...others] = slotIds;
  const what = capital(slotPhrase(first, null, names));
  const who = others.length === 0 ? `${what} is` : `${what} and ${plural(others.length, 'other track', 'other tracks')} with plugins are`;
  return {
    key: TOO_MANY_PLUGIN_TRACKS_KEY,
    kind: 'pluginChainLoadUnavailable',
    slotIds,
    banner: {
      severity: 'warning',
      title: 'Too many plugin tracks',
      message: `${who} silent: the project has more tracks with plugins, all scenes counted, than ${APP_DISPLAY_NAME} plays at once on Windows. Freeze some, and the silent ones play again by themselves. Renders have every track.`,
      sticky: false,
    },
  };
}

/** Told once, when the first track falls silent; the count is kept current without telling it again. */
function silentTrackStep(prev: readonly CorePlaybackIssue[], slotId: string, names: CoreNoticeNames | null): PlaybackNoticeStep {
  const held = prev.find((i) => i.key === TOO_MANY_PLUGIN_TRACKS_KEY)?.slotIds ?? [];
  return aggregate(prev, silentTracksIssue([...held.filter((s) => s !== slotId), slotId], names));
}

/** The issue with only the slots that `stays` keeps: null when none is left, the issue itself when all stay. */
function keepSilentTracks(issue: CorePlaybackIssue, names: CoreNoticeNames | null, stays: (slotId: string) => boolean): CorePlaybackIssue | null {
  const left = issue.slotIds.filter(stays);
  if (left.length === issue.slotIds.length) return issue;
  return left.length === 0 ? null : silentTracksIssue(left, names);
}

/** One notice applied to the held issues: the issues after it and what to tell the user now (null: nothing new). */
export interface PlaybackNoticeStep {
  issues: CorePlaybackIssue[];
  toast: CoreProjectBanner | null;
}

function sameBanner(a: CoreProjectBanner, b: CoreProjectBanner): boolean {
  return a.title === b.title && a.message === b.message && a.severity === b.severity;
}

function put(prev: readonly CorePlaybackIssue[], issue: CorePlaybackIssue): PlaybackNoticeStep {
  const held = prev.find((i) => i.key === issue.key);
  // The same words again are not told again (a pluginNotResolved's scan code is kept current: S-541 resolves by it).
  if (held && sameBanner(held.banner, issue.banner)) return { issues: prev.map((i) => (i.key === issue.key ? issue : i)), toast: null };
  return { issues: [...prev.filter((i) => i.key !== issue.key), issue], toast: issue.banner };
}

/**
 * Apply one notice of a {@link PLAYBACK_NOTICE_KINDS} kind; null for any other kind (the caller's own words apply).
 * The same state again is not told again (deduped per state change); an empty zone set clears the zones' issue.
 */
export function applyPlaybackNotice(prev: readonly CorePlaybackIssue[], n: CoreProjectNotice, names: CoreNoticeNames | null): PlaybackNoticeStep | null {
  if (!PLAYBACK_NOTICE_KINDS.has(n.kind)) return null;
  if (n.kind === 'pluginResolved') return { issues: resolveIssues(prev, str(n.slotId), str(n.code), names), toast: null };
  if (n.kind === 'clipsUnheard') return replaceClipsUnheard(prev, n.items, names);
  if (n.kind === 'zoneOverBudget') {
    const zones = zonesOf(n.zones);
    if (zones.length === 0) return { issues: prev.filter((i) => i.key !== ZONES_ISSUE_KEY), toast: null };
    const { banner, slotIds } = zoneBanner(n, zones, names);
    return put(prev, { key: ZONES_ISSUE_KEY, kind: n.kind, slotIds, banner });
  }
  if (RUNTIME_NOTICE_KINDS.has(n.kind)) return runtimeStep(prev, n, names);
  // S-761: an event: told, nothing held (no notice says it is over). The session merges a burst before telling it
  // (core-project-session `queuePlaybackEvent`); called alone, one notice is one toast.
  if (PLAYBACK_EVENT_KINDS.has(n.kind)) return { issues: [...prev], toast: playbackEventBanner(n, names) };
  const banner = pluginBanner(n, names);
  if (!banner) return null;
  const slotId = str(n.slotId);
  if (n.kind === 'pluginChainLoadUnavailable' && n.code === TOO_MANY_PLUGIN_TRACKS_KEY && slotId) return silentTrackStep(prev, slotId, names);
  // An edit lost is an event, not a state: told once, nothing held.
  if (n.kind === 'pluginStateLost' || !slotId) return { issues: [...prev], toast: banner };
  const code = n.kind === 'pluginNotResolved' || n.kind === 'pluginNotice' ? str(n.code) : null;
  const key = n.kind === 'pluginNotice' ? `${n.kind}:${slotId}:${code ?? ''}` : `${n.kind}:${slotId}`;
  return put(prev, { key, kind: n.kind, slotIds: [slotId], banner, ...(code ? { code } : {}), ...(n.kind === 'pluginNotResolved' ? { row: pluginNotResolvedRow(n, names) } : {}) });
}

// ---------------------------------------------------------------------------------------------------------------
// S-563: the store's, the compile's and the live chains' notices (the open project)
// ---------------------------------------------------------------------------------------------------------------

/** A file's name for a sentence (`the audio file "kick.wav"`), or `an audio file` for a content-hash name or none. */
function audioFile(path: unknown): string {
  const p = str(path);
  if (!p) return 'an audio file';
  const base = lastPathPart(p);
  const stem = base.replace(/\.[A-Za-z0-9]{1,5}$/, '');
  return base === '' || /^(sha256[:-])?[0-9a-f]{32,}$/i.test(stem) ? 'an audio file' : `the audio file "${base}"`;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

/** Why an audio file can't be read (`std::io::ErrorKind`'s Debug name), as the end of a clause, or ''. */
function readWhy(error: unknown): string {
  switch (str(error)) {
    case 'NotFound':
      return " (it isn't there any more)";
    case 'PermissionDenied':
      return ' (permission denied)';
    default:
      return '';
  }
}

/** The key of a held file issue: the content hash, else the path. */
function fileKey(kind: string, n: CoreProjectNotice): string {
  return `${kind}:${str(n.sha) ?? str(n.path) ?? '?'}`;
}

/** `"a.wav", "b.wav" and 3 more` from the named files (unnamed ones counted in the more), or ''. */
function fileList(names: readonly string[], total: number): string {
  const shown = names.slice(0, 3).map((x) => `"${x}"`);
  const more = total - shown.length;
  if (shown.length === 0) return '';
  if (more > 0) return `${shown.join(', ')} and ${more} more`;
  if (shown.length === 1) return shown[0];
  return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

/** A path's file name for a list (null for a content-hash name or none). */
function nameOf(path: unknown): string | null {
  const f = audioFile(path);
  const m = /^the audio file "(.*)"$/.exec(f);
  return m ? m[1] : null;
}

/** The words of a per-file kind for one file (its sentence) or several (counted, up to three named). */
function perFileBanner(kind: string, n: CoreProjectNotice, k: number, names: readonly string[]): CoreProjectBanner {
  const one = k === 1;
  const subject = one ? capital(audioFile(n.path)) : `${k} audio files${names.length > 0 ? ` (${fileList(names, k)})` : ''}`;
  const they = one ? 'it is' : 'they are';
  switch (kind) {
    case 'blobCorrupt':
      return {
        severity: 'error',
        title: one ? 'Audio file damaged' : 'Audio files damaged',
        message: `${subject} in this project ${one ? 'is' : 'are'} damaged (${one ? 'its contents don\'t' : 'their contents don\'t'} match what was saved), so ${they} silent. Import the original ${one ? 'file' : 'files'} again to replace ${one ? 'it' : 'them'}.`,
        sticky: false,
      };
    case 'audioUnavailable':
      return {
        severity: 'warning',
        title: one ? "Audio file can't be read" : "Audio files can't be read",
        message: `${subject} can't be read${one ? readWhy(n.error) : ''}, so ${they} silent. If ${one ? 'it is' : 'they are'} on an external drive, connect it and reopen the project.`,
        sticky: false,
      };
    case 'audioUndecodable':
      return {
        severity: 'warning',
        title: one ? "Audio file can't be played" : "Audio files can't be played",
        message: `${subject} ${one ? "isn't" : "aren't"} in a format the new engine can play, so ${they} silent. Convert ${one ? 'it' : 'them'} to WAV and import ${one ? 'it' : 'them'} again.`,
        sticky: false,
      };
    default:
      return {
        severity: 'warning',
        title: one ? 'Sample too large for the sampler' : 'Samples too large for the sampler',
        message: one
          ? `${subject} (${megabytes(n.bytes)}) is over the ${megabytes(n.limit)} limit for a sampler sample, so its notes are silent. Use a shorter sample, or put it on an audio track instead.`
          : `${subject} are over the ${megabytes(n.limit)} limit for a sampler sample, so their notes are silent. Use shorter samples, or put them on audio tracks instead.`,
        sticky: false,
      };
  }
}

/**
 * Red team (1): a per-file kind is ONE issue per kind, counting its files (40 clips on an unplugged drive are one
 * toast and one header line, not 40), told when it first appears and then kept current without telling again.
 */
function perFileAggregate(prev: readonly CorePlaybackIssue[], n: CoreProjectNotice): PlaybackNoticeStep {
  const held = prev.find((i) => i.key === n.kind);
  const id = str(n.sha) ?? str(n.path);
  // The same file again changes nothing.
  if (held && id && (held.shas ?? []).includes(id)) return { issues: [...prev], toast: null };
  const shas = withSha(held?.shas, id);
  const files = [...(held?.files ?? [])];
  const name = nameOf(n.path);
  if (name && !files.includes(name)) files.push(name);
  const k = Math.max(shas.length, 1);
  return aggregate(prev, { key: n.kind, kind: n.kind, slotIds: [], shas, files, banner: perFileBanner(n.kind, n, k, files) });
}

function fileIssue(prev: readonly CorePlaybackIssue[], n: CoreProjectNotice, banner: CoreProjectBanner, extra: Partial<CorePlaybackIssue> = {}): PlaybackNoticeStep {
  return put(prev, { key: fileKey(n.kind, n), kind: n.kind, slotIds: [], banner, ...extra });
}

/** An aggregate issue: told when it first appears, then kept current without telling again (rate limit). */
function aggregate(prev: readonly CorePlaybackIssue[], issue: CorePlaybackIssue): PlaybackNoticeStep {
  const held = prev.some((i) => i.key === issue.key);
  return held ? { issues: prev.map((i) => (i.key === issue.key ? issue : i)), toast: null } : { issues: [...prev, issue], toast: issue.banner };
}

function withSha(list: readonly string[] | undefined, sha: string | null): string[] {
  const out = [...(list ?? [])];
  if (sha && !out.includes(sha)) out.push(sha);
  return out;
}

/** One `notCompiled` item as a sentence, named from the held document. */
function notCompiledSentence(item: Record<string, unknown>, names: CoreNoticeNames | null): string {
  const trackName = (id: unknown): string | null => {
    const t = str(id) && names ? names.track(str(id) as string) : null;
    return t ? quoted(t) : null;
  };
  switch (item.what) {
    case 'external': {
      const what = capital(slotPhrase(str(item.slotId), str(item.ownerId), names));
      return item.instrument === true
        ? `${what} isn't loaded in the new engine yet, so its notes are silent.`
        : `${what} isn't loaded in the new engine yet, so the sound passes through it.`;
    }
    case 'tracktionFx': {
      const s = str(item.slotId) && names ? names.slot(str(item.slotId) as string) : null;
      const owner = s?.owner ?? trackName(item.ownerId);
      const fx = str(item.builtin) ?? 'built-in effect';
      return `The built-in ${fx}${owner ? ` on ${owner}` : ''} isn't played by the new engine yet, so the sound passes through it.`;
    }
    case 'streamed': {
      const owner = trackName(item.trackId);
      return `A sample in the sampler${owner ? ` on ${owner}` : ''} is too large to keep in memory, so its notes are silent.`;
    }
    case CLIPS_UNHEARD_KIND:
      return clipsUnheardSentence(str(item.slotId), str(item.trackId), names, 'live');
    default:
      return 'Part of the project is not played by the new engine yet.';
  }
}

function notCompiledItems(n: CoreProjectNotice): Record<string, unknown>[] {
  return Array.isArray(n.items) ? n.items.filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x)) : [];
}

/** The composition's items (every `what` but the arrangement's bus effects), told and not held. */
function notCompiledBanner(items: readonly Record<string, unknown>[], names: CoreNoticeNames | null): CoreProjectBanner | null {
  if (items.length === 0) return null;
  const shown = items.slice(0, 3).map((i) => notCompiledSentence(i, names));
  const more = items.length - shown.length;
  return {
    severity: 'warning',
    title: "Some parts don't play yet",
    // S-605: S-593 streams long clips, so no item of the core's is silent live yet heard in renders.
    message: `${shown.join(' ')}${more > 0 ? ` And ${more} more.` : ''} Renders sound the same as live playback.`,
    sticky: false,
  };
}

/**
 * A `notCompiled` notice: the composition's items told as before (once per new item: the core's dedupe), the
 * arrangement's bus effects into their one held issue ({@link busFxStep}). One toast for both.
 */
function notCompiledStep(prev: readonly CorePlaybackIssue[], n: CoreProjectNotice, names: CoreNoticeNames | null): PlaybackNoticeStep {
  const items = notCompiledItems(n);
  const fx = arrangementBusFxItems(items);
  const other = notCompiledBanner(items.filter((i) => i.what !== ARRANGEMENT_BUS_FX_WHAT), names);
  // S-821: each clipsDropped item is also held (until the document no longer has that head), so a headless read sees it
  const held = withClipsUnheard(prev, items, names);
  if (fx.length === 0) return { issues: held, toast: other };
  const step = busFxStep(held, fx, names);
  const toast = other && step.toast ? { ...other, message: `${other.message} ${step.toast.message}` } : (other ?? step.toast);
  return { issues: step.issues, toast };
}

function runtimeStep(prev: readonly CorePlaybackIssue[], n: CoreProjectNotice, names: CoreNoticeNames | null): PlaybackNoticeStep | null {
  const told = (banner: CoreProjectBanner | null): PlaybackNoticeStep => ({ issues: [...prev], toast: banner });
  switch (n.kind) {
    case 'blobCorrupt':
    case 'audioUnavailable':
    case 'audioUndecodable':
    case 'zoneTooLarge':
      return perFileAggregate(prev, n);
    case 'audioOverBudget':
      // Nothing is silent: what is over may be taken out of memory and read again. So it is a quiet line, never a toast,
      // and it goes when the engine says that nothing is over any more.
      if (n.unwiredBytes === 0) return { issues: prev.filter((i) => i.key !== n.kind), toast: null };
      return {
        ...aggregate(prev, {
          key: n.kind,
          kind: n.kind,
          slotIds: [],
          banner: {
            severity: 'info',
            title: 'Large song',
            message: "This song has more audio than Studio can keep ready in this computer's memory. All of it plays, but a scene may start late. Exports are not affected.",
            sticky: false,
          },
        }),
        toast: null,
      };
    case 'mlockRefused': {
      const held = prev.find((i) => i.key === 'mlockRefused');
      const shas = withSha(held?.shas, str(n.sha));
      const k = Math.max(shas.length, 1);
      return aggregate(prev, {
        key: 'mlockRefused',
        kind: n.kind,
        slotIds: [],
        shas,
        banner: {
          severity: 'warning',
          title: 'Some audio not kept ready',
          message: `macOS refused the memory to keep ${k === 1 ? 'an audio file' : `${k} audio files`} ready for playback, so ${k === 1 ? 'it' : 'they'} may not play live. Close other apps to free memory, then reopen the project. Renders still include everything.`,
          sticky: false,
        },
      });
    }
    case 'nonFiniteSamples': {
      const held = prev.find((i) => i.key === 'nonFiniteSamples');
      const shas = withSha(held?.shas, str(n.sha));
      const total = (held?.total ?? 0) + (num(n.count) ?? 0);
      const k = Math.max(shas.length, 1);
      return aggregate(prev, {
        key: 'nonFiniteSamples',
        kind: n.kind,
        slotIds: [],
        shas,
        total,
        banner: {
          severity: 'warning',
          title: 'Damaged samples silenced',
          message: `${k === 1 ? 'An audio file' : `${k} audio files`} in this project held ${total === 1 ? '1 sample value' : `${total} sample values`} that aren't valid numbers; they play as silence so they can't harm your speakers. The rest of the sound is unchanged.`,
          sticky: false,
        },
      });
    }
    case 'audioCollecting': {
      const file = audioFile(n.path);
      return fileIssue(
        prev,
        n,
        {
          severity: 'info',
          title: 'Copying audio into the project',
          message: `${capital(file)} (${megabytes(n.bytes)}) is large and lives outside the project, so it is being copied in. It is silent until the copy is done.`,
          sticky: false,
        },
        { file }
      );
    }
    case 'audioCollected': {
      const key = fileKey('audioCollecting', n);
      const held = prev.find((i) => i.key === key);
      // Told only when its copy was told: otherwise it simply plays.
      if (!held) return { issues: [...prev], toast: null };
      return {
        issues: prev.filter((i) => i.key !== key),
        toast: { severity: 'info', title: 'Audio copied into the project', message: `${capital(held.file ?? 'an audio file')} is in the project now and plays.`, sticky: false },
      };
    }
    case 'compileFailed':
    case 'publishFailed':
      // Once per distinct error (play.rs `error`); the schedule from before the change keeps playing.
      return told(
        str(n.errorCode) === 'ARRANGEMENT'
          ? {
              severity: 'error',
              title: 'Arrangement playback not updated',
              message: "The arrangement couldn't be prepared for playback, so it plays as it was before the last change. Undo the change, or save and reopen the project.",
              sticky: false,
            }
          : {
              severity: 'error',
              title: 'Playback not updated',
              message: "The last change couldn't be prepared for playback, so you still hear the project as it was before it. Undo the change, or save and reopen the project.",
              sticky: false,
            }
      );
    case 'notCompiled':
      return notCompiledStep(prev, n, names);
    case 'pluginChainRebuildFailed': {
      // live_chains.rs: `{ownerId, slotIds, reason}`, once per chain; resolved by `pluginResolved {slotId: slotIds[0],
      // code: "pluginChainRebuildFailed"}`. The old chain keeps playing.
      const slotIds = Array.isArray(n.slotIds) ? n.slotIds.filter((x): x is string => typeof x === 'string' && x !== '') : [];
      const first = slotIds[0] ?? null;
      const s = first && names ? names.slot(first) : null;
      const ownerTrack = str(n.ownerId) && names ? names.track(str(n.ownerId) as string) : null;
      const owner = s?.owner ?? (ownerTrack ? quoted(ownerTrack) : null);
      const banner: CoreProjectBanner = {
        severity: 'warning',
        title: 'Plugin change not applied',
        message: `The plugins on ${owner ?? 'a track'} couldn't be reloaded after a change, so ${owner ? 'it keeps' : 'the track keeps'} playing with its previous plugin setup. Undo the change, or remove and add the plugin again.`,
        sticky: false,
      };
      if (!first) return told(banner);
      return put(prev, { key: `${n.kind}:${first}`, kind: n.kind, slotIds, banner });
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// S-719: an arrangement bus's effects (core `l2-package` 2295b26e, S-717)
// ---------------------------------------------------------------------------------------------------------------

/** The `notCompiled` item's `what` for an arrangement bus effect, and the key (and kind) of their one issue. */
const ARRANGEMENT_BUS_FX_WHAT = 'arrangementBusFx';
export const ARRANGEMENT_BUS_FX_ISSUE_KEY = ARRANGEMENT_BUS_FX_WHAT;

/**
 * Whether an arrangement export plays the External bus effects the live arrangement does not. False on `l2-package`
 * 2295b26e: arr_render.rs plays no bus FX either ("until bus FX are hosted on the arrangement's buses", KI-22; S-715
 * render and S-716 live are not built). Flip it when S-715 lands. It never applies to a legacy-engine built-in: none is
 * created on an arrangement bus, live or rendered (compile/src/arrangement/mod.rs `ArrNotCompiled`; C++ `createBusFx`
 * makes External plugins only), so built-ins always have their own sentence ({@link arrangementBusFxBanner}).
 */
export const ARRANGEMENT_BUS_FX_IN_EXPORTS = false;

/** One bus effect the arrangement does not play: an `arrangementBusFx` item, or a `getState.buses[].fx` entry. */
export interface ArrangementBusFxRef {
  /** The core's identity for it (arr_play.rs `not_compiled_items`): the slot, else `<busKey>#<fxIndex>`. Never shown. */
  id: string;
  slotId: string | null;
  busKey: string | null;
  pluginId: string | null;
  /** Core slot kind for an external or legacy built-in effect. */
  kind: string | null;
  /** getState's `fx[].name` (the notice has none); shown only when it is a plain name ({@link plainFxName}). */
  name: string | null;
}

/** One effect as the core names it (`{slotId, pluginId, kind, name?}`), on its bus (`busKey`) at `fxIndex`. */
export function arrangementBusFxRef(r: Record<string, unknown>, busKey: string | null, fxIndex: number | null): ArrangementBusFxRef {
  const slotId = str(r.slotId);
  return { id: slotId ?? `${busKey ?? '?'}#${fxIndex ?? '?'}`, slotId, busKey, pluginId: str(r.pluginId), kind: str(r.kind), name: str(r.name) };
}

/** The `arrangementBusFx` items of a `notCompiled` notice's `items`, in the core's order, without repeats. */
export function arrangementBusFxItems(items: readonly Record<string, unknown>[]): ArrangementBusFxRef[] {
  const out: ArrangementBusFxRef[] = [];
  for (const i of items) {
    if (i.what !== ARRANGEMENT_BUS_FX_WHAT) continue;
    const ref = arrangementBusFxRef(i, str(i.busKey), num(i.fxIndex));
    if (!out.some((x) => x.id === ref.id)) out.push(ref);
  }
  return out;
}

/** the legacy engine's built-ins by name (resolver-source.ts `BUILTIN_NAMES`; this module stays pure, so a copy). */
const BUILTIN_FX_NAMES: Readonly<Record<string, string>> = {
  reverb: 'Reverb',
  delay: 'Delay',
  chorus: 'Chorus',
  phaser: 'Phaser',
  compressor: 'Compressor/Limiter',
  eq4: '4-Band Equaliser',
};

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

/** A legacy-engine built-in (see the exact kind check below): never played in arrangements, so never "yet" and never in exports. */
function isBuiltin(r: ArrangementBusFxRef): boolean {
  return r.kind === 'tracktion';
}

/**
 * getState's `fx[].name` when it is a plain name, quoted, else null. On 2295b26e the core echoes the `pluginId` there
 * (arr_play.rs `user_fx`), which is not a display name: the id-derived name is used instead.
 */
function plainFxName(r: ArrangementBusFxRef): string | null {
  const n = r.name?.trim() ?? '';
  if (n === '' || n === r.pluginId || n.length > 64) return null;
  if (UUID_LIKE.test(n) || /[0-9a-f]{8,}/i.test(n) || /^(VST3?|AU|AudioUnit|LV2|CLAP)[-:]/i.test(n)) return null;
  return /^[\p{L}\p{N}][\p{L}\p{N} .,'&+()/-]*$/u.test(n) ? quoted(n) : null;
}

/** An effect's name from the core's `pluginId` alone (no document), quoted, or null: never an id. */
function busFxNameOf(pluginId: string | null, kind: string | null): string | null {
  if (!pluginId) return null;
  if (kind === 'tracktion') {
    const known = BUILTIN_FX_NAMES[pluginId];
    return known ? quoted(known) : /^[a-z][a-z0-9]*$/i.test(pluginId) ? quoted(capital(pluginId)) : null;
  }
  // The plugin identifier string is "<format>-<name>-<file hash>-<uid>" (the name may hold '-'): the name part only.
  const parts = pluginId.split('-');
  const name = parts.length >= 4 ? parts.slice(1, -2).join('-').trim() : '';
  return name !== '' && !UUID_LIKE.test(name) ? quoted(name) : null;
}

/** The bus a `busKey` (`{sceneId}|{panel}`, the panel's id or, when two buses share a panel, the bus's uuid) names. */
function busOfKey(busKey: string | null): string | null {
  const panel = pluginIdOfBusKey(busKey);
  if (!panel || UUID_LIKE.test(panel)) return null;
  const label = panelBusLabel(panel);
  return label === 'panel' ? null : `the ${label.toLowerCase()} bus`;
}

/** `"RC-20 Retro Color" on the drum bus in "Verse"`, `an effect on the drum bus`, `"Reverb"`, or null (nothing named). */
function busFxPhrase(r: ArrangementBusFxRef, names: CoreNoticeNames | null): string | null {
  const s = r.slotId && names ? names.slot(r.slotId) : null;
  const fx = s ? quoted(s.plugin) : (plainFxName(r) ?? busFxNameOf(r.pluginId, r.kind));
  const bus = s?.owner ?? busOfKey(r.busKey);
  if (fx && bus) return `${fx} on ${bus}`;
  if (fx) return fx;
  return bus ? `an effect on ${bus}` : null;
}

/** `This arrangement's bus effect "X" on ...` / `... bus effects (A and B)` / `... 2 bus effects`, for one kind. */
function busFxSubject(fx: readonly ArrangementBusFxRef[], names: CoreNoticeNames | null, lead: string, what: string): string {
  const phrases: string[] = [];
  let unnamed = 0;
  for (const r of fx) {
    const p = busFxPhrase(r, names);
    if (p && !phrases.includes(p)) phrases.push(p);
    else if (!p) unnamed += 1;
  }
  const list = listOf(phrases, unnamed);
  if (fx.length === 1) return `${lead} ${what}${list ? ` ${list}` : ''}`;
  return `${lead} ${list ? `${what}s (${list})` : `${fx.length} ${what}s`}`;
}

/**
 * The words for the arrangement bus effects that do not play (one issue for all of them), or null for none. Two
 * kinds, two sentences: an External is not played by the new engine YET (S-715 render, S-716 live; `inExports` once
 * renders host them); a legacy-engine built-in is never played in arrangements (its reason in the core), so no "yet",
 * and `inExports` never applies to it.
 */
export function arrangementBusFxBanner(
  fx: readonly ArrangementBusFxRef[],
  names: CoreNoticeNames | null,
  inExports: boolean = ARRANGEMENT_BUS_FX_IN_EXPORTS
): CoreProjectBanner | null {
  if (fx.length === 0) return null;
  const externals = fx.filter((r) => !isBuiltin(r));
  const builtins = fx.filter(isBuiltin);
  const sentences: string[] = [];
  if (externals.length > 0) {
    const one = externals.length === 1;
    const subject = busFxSubject(externals, names, "This arrangement's", 'bus effect');
    const without = one ? 'its bus plays without it' : 'their buses play without them';
    sentences.push(
      inExports
        ? `${subject} ${one ? 'plays' : 'play'} in exports, but not yet in live playback on the new engine: live, ${without}.`
        : `${subject} ${one ? "isn't" : "aren't"} played by the new engine yet, live or in exports: ${without}.`
    );
  }
  if (builtins.length > 0) {
    const one = builtins.length === 1;
    const subject = busFxSubject(builtins, names, externals.length > 0 ? 'The' : "This arrangement's", 'built-in bus effect');
    sentences.push(`${subject} ${one ? "isn't" : "aren't"} played in arrangements, live or in exports: ${one ? 'its bus plays without it' : 'their buses play without them'}.`);
  }
  return {
    severity: 'warning',
    title: inExports && externals.length > 0 ? 'Bus effects not in live playback' : "Bus effects don't play in the arrangement",
    message: sentences.join(' '),
    sticky: false,
  };
}

function busFxIssue(fx: ArrangementBusFxRef[], names: CoreNoticeNames | null): CorePlaybackIssue | null {
  const banner = arrangementBusFxBanner(fx, names);
  if (!banner) return null;
  const slotIds = fx.map((r) => r.slotId).filter((x): x is string => x !== null);
  return { key: ARRANGEMENT_BUS_FX_ISSUE_KEY, kind: ARRANGEMENT_BUS_FX_ISSUE_KEY, slotIds, banner, busFx: fx };
}

/**
 * The core raises each enabled bus effect once while it stays in the cue (and again after it left and came back:
 * arr_play.rs `flag_not_compiled`), per FX per cue. Here they are ONE issue (red team (1)'s rule): told when it first
 * appears, then kept current (a new effect joins its list) without telling again.
 */
function busFxStep(prev: readonly CorePlaybackIssue[], fx: readonly ArrangementBusFxRef[], names: CoreNoticeNames | null): PlaybackNoticeStep {
  const held = prev.find((i) => i.key === ARRANGEMENT_BUS_FX_ISSUE_KEY);
  const all = [...(held?.busFx ?? [])];
  for (const r of fx) if (!all.some((x) => x.id === r.id)) all.push(r);
  const issue = busFxIssue(all, names);
  return issue ? aggregate(prev, issue) : { issues: [...prev], toast: null };
}

// ---------------------------------------------------------------------------------------------------------------
// S-761: the arrangement's live bus effects (core `l2-package` 980bda46, S-716)
// ---------------------------------------------------------------------------------------------------------------

/** `"RC-20" on the drum bus in "Verse"` (a bus slot of the document), else `a bus effect`. */
function busSlotPhrase(slotId: string | null, names: CoreNoticeNames | null): string {
  const s = slotId && names ? names.slot(slotId) : null;
  if (!s) return 'a bus effect';
  return s.owner ? `${quoted(s.plugin)} on ${s.owner}` : quoted(s.plugin);
}

/**
 * One burst of `busFxEditDropped` (the core can publish up to 64 at the end of one turn): ONE banner naming the first
 * effect and counting the others (red team F1). `total` counts the burst's notices, kept or not (the session bounds
 * what it keeps). `kept: "composition"` is also sent with nothing playing (red team F2), so the words never say the
 * scenes are playing; `"arrangement"` is sent only while the arrangement owns the output.
 */
function busFxEditDroppedBanner(ns: readonly CoreProjectNotice[], total: number, names: CoreNoticeNames | null): CoreProjectBanner | null {
  if (ns.length === 0) return null;
  const slots: Array<string | null> = [];
  for (const n of ns) {
    const id = str(n.slotId);
    if (id === null || !slots.includes(id)) slots.push(id);
  }
  const more = slots.length - 1 + Math.max(0, total - ns.length);
  const many = more > 0;
  const what = capital(busSlotPhrase(slots[0], names));
  const subject = many ? `${what} and ${more} more bus effect${more === 1 ? '' : 's'} were` : `${what} was`;
  const edit = many ? 'edits were' : 'edit was';
  const kept = new Set(ns.map((n) => n.kept));
  const only = kept.size === 1 ? [...kept][0] : null;
  const outcome =
    only === 'arrangement'
      ? `The arrangement's ${edit} kept because the arrangement is playing; the scenes' ${edit} dropped.`
      : only === 'composition'
        ? `The scenes' ${edit} kept (the arrangement is not playing); the arrangement's ${edit} dropped.`
        : many
          ? 'For each, one edit was kept and the other was dropped.'
          : 'One edit was kept and the other was dropped.';
  const after = many ? 'Each effect now has the kept settings in both places.' : 'Both now have the kept settings.';
  return {
    severity: 'warning',
    title: many ? 'Bus effect edits not kept' : 'Bus effect edit not kept',
    message: `${subject} edited in two places at once (in the scenes and in the arrangement). ${outcome} ${after}`,
    sticky: false,
  };
}

/** One burst of `arrangementBusFxLoading`: the effects of every notice, without repeats, in one banner. */
function arrangementBusFxLoadingBanner(ns: readonly CoreProjectNotice[], names: CoreNoticeNames | null): CoreProjectBanner | null {
  const fx = arrangementBusFxItems(ns.flatMap((n) => notCompiledItems(n)));
  if (fx.length === 0) return null;
  const one = fx.length === 1;
  const subject = busFxSubject(fx, names, "This arrangement's", 'bus effect');
  return {
    severity: 'warning',
    title: 'Bus effects still loading',
    message: `${subject} ${one ? 'is' : 'are'} still loading, so ${one ? 'its bus plays' : 'their buses play'} silent until ${one ? 'it is' : 'they are'} ready.`,
    sticky: false,
  };
}

/**
 * S-761 (red team F1): the ONE banner for a burst of {@link PLAYBACK_EVENT_KINDS} notices of one kind (`total`: how
 * many arrived, when more than `ns` were kept), or null (another kind, or nothing to name). The session tells it once
 * per kind per burst and keeps it as the kind's last event (project_get_status `playbackEvents`, D-499).
 */
export function playbackEventsBanner(kind: string, ns: readonly CoreProjectNotice[], names: CoreNoticeNames | null, total: number = ns.length): CoreProjectBanner | null {
  const same = ns.filter((n) => n.kind === kind);
  switch (kind) {
    case 'busFxEditDropped':
      return busFxEditDroppedBanner(same, Math.max(total, same.length), names);
    case 'arrangementBusFxLoading':
      return arrangementBusFxLoadingBanner(same, names);
    case 'audioNearLimit':
      // (The engine's own reason names a larger buffer; the app cannot change that yet, so the words do not send you there.)
      return same.some((n) => n.code === 'manyPluginTracks')
        ? {
            severity: 'warning',
            title: 'Many plugin tracks at once',
            message: 'Many tracks with plugins play at once, and the sound may break up. Freeze some of them to make room. Renders are not affected.',
            sticky: false,
          }
        : null;
    default:
      return null;
  }
}

/** S-761: the words of ONE {@link PLAYBACK_EVENT_KINDS} notice (a burst of one), or null for any other kind. */
export function playbackEventBanner(n: CoreProjectNotice, names: CoreNoticeNames | null): CoreProjectBanner | null {
  return playbackEventsBanner(n.kind, [n], names);
}

/** S-761: a burst of one event kind as the session keeps it (the last burst per kind; never in `notices`). */
export interface CorePlaybackEvent {
  kind: string;
  /** How many notices the burst carried. */
  count: number;
  banner: CoreProjectBanner;
  /** The burst's last notice, as the core sent it. */
  last: CoreProjectNotice;
  /** ISO time it was told. */
  at: string;
}

// ---------------------------------------------------------------------------------------------------------------
// S-563: the engine's notices (not about the open project: told with or without one)
// ---------------------------------------------------------------------------------------------------------------

/** The engine-wide kinds (plus `audioUnavailable` with no file: the store could not start; {@link isEngineNotice}). */
export const ENGINE_NOTICE_KINDS: ReadonlySet<string> = new Set([
  'fdLimitLow',
  'deviceRefused',
  'deviceLost',
  // D-825: the cpal device path (Linux): a device that keeps no clock, and a memory-lock limit under the wire budget
  'deviceDegraded',
  'memlockLow',
  'memoryPressure',
  'takeRecovered',
  'takeUnrecoverable',
  'takeLost',
  'takeUnreachable',
  'takeJournalUnreadable',
  'takeJournalBadLine',
  'takeRecoveryFailed',
  'takeFinalizeFailed',
  // core:notices (machine_settings.rs): the machine settings record could not be read at startup
  'settingsLoadFailed',
]);

/** S-563: how long an engine notice of these kinds stays told (others: once per engine run). */
export const ENGINE_NOTICE_COOLDOWN_MS: Readonly<Record<string, number>> = { memoryPressure: 10 * 60_000 };

export function isEngineNotice(n: CoreProjectNotice): boolean {
  return ENGINE_NOTICE_KINDS.has(n.kind) || (n.kind === 'audioUnavailable' && str(n.sha) === null && str(n.path) === null);
}

/** What makes two engine notices the same for telling once. */
export function engineNoticeKey(n: CoreProjectNotice): string {
  switch (n.kind) {
    case 'deviceRefused':
    case 'deviceLost':
      return `${n.kind}:${str(n.device) ?? ''}:${str(n.reason) ?? ''}`;
    case 'deviceDegraded':
      return `${n.kind}:${str(n.device) ?? ''}`;
    case 'takeRecovered':
    case 'takeUnrecoverable':
    case 'takeLost':
    case 'takeUnreachable':
      return `${n.kind}:${str(n.filePath) ?? ''}`;
    case 'takeFinalizeFailed':
      return `${n.kind}:${str(n.tmpPath) ?? ''}:${num(n.chunkIndex) ?? ''}`;
    case 'takeJournalBadLine':
      return `${n.kind}:${str(n.line) ?? ''}`;
    default:
      return n.kind;
  }
}

/** A sentence's first letter upper-cased. */
function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** The audio output a device notice names, for a sentence. */
function deviceName(device: unknown): string {
  const d = str(device);
  if (!d || d === 'default') return 'the default audio output';
  return isOpaqueDeviceId(d) ? 'the audio output you chose' : `the audio output "${d}"`;
}

/** The engine notices' audio advice for a platform: macOS's own settings, or the Linux sound settings. */
function soundSettings(platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    // D-872: the Windows remedy, not the macOS one.
    return "Windows Sound settings (Settings > System > Sound; under the device's properties, let apps use it in shared mode)";
  }
  return platform === 'linux'
    ? "your system's Sound settings (and, for a specific device, the engine's audio device setting)"
    : 'macOS Sound settings and its buffer size in Audio MIDI Setup';
}

/** A device refusal's `reason` (hal.rs `Refusal::kind`), as the end of a clause. */
function deviceWhy(reason: unknown, platform: NodeJS.Platform = 'darwin'): string {
  switch (str(reason)) {
    case 'belowFloor':
      return 'its buffer size is too small';
    case 'invalidConfig':
      return "its sample rate or buffer size isn't one the engine accepts";
    case 'hogged':
      return 'another app has exclusive use of it';
    case 'sharedWithAnotherClient':
      return 'another app is using it';
    case 'format':
      return "its audio format isn't supported";
    case 'channels':
      return 'it has fewer than 2 output channels';
    case 'noSuchDevice':
      return "it isn't connected";
    case 'noDevice':
      return 'no audio output was found';
    case 'noBuiltInSpeaker':
      return `${SYSTEM_WORDS.thisComputer}'s built-in speakers weren't found`;
    case 'ambiguousSpeaker':
      return 'more than one built-in output matches';
    case 'notAlive':
      return 'it stopped responding';
    case 'changed':
      return 'another app changed its sample rate or buffer size';
    case 'backend':
      return platform === 'linux' ? 'the audio system refused it' : 'the audio system reported an error';
    default:
      if (platform === 'win32') return 'Windows reported an error';
      return platform === 'linux' ? 'the audio system reported an error' : 'macOS reported an error';
  }
}

function seconds(ms: unknown): string | null {
  const v = num(ms);
  if (v === null || v <= 0) return null;
  const s = Math.max(1, Math.round(v / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

/**
 * The banner for an engine notice ({@link isEngineNotice}), or null for another kind. `platform` words the advice for
 * the OS the engine runs on (the session passes `process.platform`; macOS's wording otherwise).
 */
export function engineNoticeBanner(n: CoreProjectNotice, platform: NodeJS.Platform = 'darwin'): CoreProjectBanner | null {
  const file = (p: unknown): string => {
    const v = str(p);
    const base = v ? lastPathPart(v) : '';
    return base !== '' ? `"${base}"` : 'its file';
  };
  switch (n.kind) {
    case 'fdLimitLow': {
      const soft = num(n.softLimit);
      const want = num(n.fdBudget);
      const cap = num(n.clientCap);
      const max = num(n.maxClients);
      return {
        severity: 'warning',
        title: 'Engine limited to fewer connections',
        message: `The new engine may only open ${soft ?? 'fewer'} files at once${want ? ` (it wants ${want})` : ''}, so it accepts ${cap ?? 'fewer'}${max ? ` of ${max}` : ''} connections. Playback and saving are not affected; if the sas command line or another tool can't connect, quit and reopen ${APP_DISPLAY_NAME}.`,
        sticky: false,
      };
    }
    case 'deviceRefused':
      // D-825: a chosen device missing at launch (unplugged): the core plays on the default output instead and the
      // choice stays saved, so this is a warning with sound, not the silent refusal below.
      if (str(n.fallback) === 'default') {
        return {
          severity: 'warning',
          title: 'Chosen audio output not connected',
          message: `${capitalise(deviceName(n.device))} isn't connected, so ${APP_DISPLAY_NAME} plays on the default audio output. Your choice is kept and used again once it's back; to change it, pick another output in Settings → Audio.`,
          sticky: false,
        };
      }
      return {
        severity: 'error',
        title: 'No sound: audio output refused',
        message: `The new engine can't use ${deviceName(n.device)} (${deviceWhy(n.reason, platform)}), so it plays silently. Check the output in ${soundSettings(platform)}, then quit and reopen ${APP_DISPLAY_NAME}.`,
        sticky: false,
      };
    case 'deviceDegraded':
      return {
        severity: 'warning',
        title: 'Audio output keeps no clock',
        message: `${capital(deviceName(n.device))} took audio faster than real time (a file or virtual output, not a sound card), so the new engine stopped treating it as a realtime device and paces it by the clock. Choose a sound card output for listening.`,
        sticky: false,
      };
    case 'memlockLow': {
      const limit = num(n.limitBytes);
      const budget = num(n.wireBudget);
      const how = memlockFix(str(n.howToRaise), platform);
      let remedy = '';
      if (how) {
        remedy = ` To fix it, ${how}, then quit and reopen ${APP_DISPLAY_NAME}.`;
      } else if (platform === 'linux') {
        remedy = ` Ask your system administrator to raise the memory-lock limit for ${APP_DISPLAY_NAME}, then quit and reopen the app.`;
      }
      return {
        severity: 'warning',
        title: 'Some samples may be silent',
        message: `The new engine may lock only ${limit !== null ? megabytes(limit) : 'a little'} of memory for samples${budget !== null ? ` (it wants ${megabytes(budget)})` : ''}, so samplers and audio clips past that play silently live (renders and bounces still include them).${remedy}`,
        sticky: false,
      };
    }
    case 'deviceLost': {
      // The engine takes the output back when the user picks it again.
      const remedy = 'Reconnect the device if it was unplugged, then pick the output again in Settings → Audio.';
      return {
        severity: 'error',
        title: 'No sound: audio output lost',
        message: `${capital(deviceName(n.device))} ${str(n.reason) === 'changed' ? 'was changed by another app (its sample rate or buffer size)' : 'stopped working or was disconnected'}, so the new engine plays silently. ${remedy}`,
        sticky: false,
      };
    }
    case 'memoryPressure': {
      const k = num(n.demoted) ?? 0;
      return {
        severity: 'warning',
        title: platform === 'darwin' ? 'Your Mac is low on memory' : 'Your system is low on memory',
        message: `${k > 0 ? `${capital(plural(k, 'audio file', 'audio files'))} now ${k === 1 ? 'plays' : 'play'}` : 'Some audio now plays'} from disk instead of memory to make room. Close other apps if playback stutters.`,
        sticky: false,
      };
    }
    case 'audioUnavailable':
      return {
        severity: 'error',
        title: 'No sound: audio files unavailable',
        message: `The new engine's audio file loader couldn't start, so no samples or audio clips can play. Quit and reopen ${APP_DISPLAY_NAME}.`,
        sticky: false,
      };
    case 'takeRecovered': {
      const len = seconds(n.durationMs);
      return {
        severity: 'info',
        title: 'Recording recovered',
        message: `A recording interrupted last time${len ? ` (${len})` : ''} was recovered and saved as ${file(n.filePath)} in its recordings folder.`,
        sticky: false,
      };
    }
    case 'takeUnrecoverable':
      return {
        severity: 'warning',
        title: "Recording couldn't be recovered",
        message: `A recording interrupted last time couldn't be repaired. Its unfinished file ${file(n.filePath)} is left where it was recorded.`,
        sticky: false,
      };
    case 'takeLost':
      return {
        severity: 'warning',
        title: 'Recording lost',
        message: `A recording interrupted last time (${file(n.filePath)}) is no longer on disk, so it couldn't be recovered.`,
        sticky: false,
      };
    case 'takeUnreachable':
      return {
        severity: 'warning',
        title: "Recording can't be reached",
        message: `A recording interrupted last time (${file(n.filePath)}) is on a drive or in a folder that can't be reached now. Connect it, then quit and reopen ${APP_DISPLAY_NAME} to recover it.`,
        sticky: false,
      };
    case 'takeJournalUnreadable':
      return {
        severity: 'warning',
        title: "Interrupted recordings can't be checked",
        message: "The list of recordings in progress can't be read, so a recording interrupted last time may not be recovered. Nothing was deleted.",
        sticky: false,
      };
    case 'takeJournalBadLine':
      return {
        severity: 'warning',
        title: 'Recording list damaged',
        message: 'An entry in the list of recordings in progress is damaged and was skipped, so a recording interrupted last time may not have been recovered.',
        sticky: false,
      };
    case 'takeRecoveryFailed':
      return {
        severity: 'warning',
        title: 'Recordings not recovered',
        message: `Recovering recordings interrupted last time failed. Nothing was deleted; it is tried again the next time ${APP_DISPLAY_NAME} starts.`,
        sticky: false,
      };
    case 'takeFinalizeFailed':
      return {
        severity: 'error',
        title: 'Recording not saved in full',
        message: `The end of the recording couldn't be written to disk. What was recorded so far is kept in ${file(n.tmpPath)}. Check that the disk has free space.`,
        sticky: false,
      };
    case 'settingsLoadFailed':
      return {
        severity: 'warning',
        title: 'Audio settings not loaded',
        message: `The new engine couldn't read ${SYSTEM_WORDS.thisComputer}'s saved audio settings${str(n.reason) ? ` (${str(n.reason)})` : ''}, so it runs with defaults (no recording latency offset) and won't change them this run. Quit and reopen ${APP_DISPLAY_NAME} to try again.`,
        sticky: false,
      };
    default:
      return null;
  }
}

/**
 * S-541: `pluginResolved {slotId, code}`: the slot's issue that `code` names is dropped (`pluginStateUnreadable`, or a
 * `pluginNotResolved` held with that scan code: a newer code for the slot is still true). No `code`: every issue of
 * the slot. The zones' issue is never touched (the core's next set clears it).
 */
function resolveIssues(prev: readonly CorePlaybackIssue[], slotId: string | null, code: string | null, names: CoreNoticeNames | null): CorePlaybackIssue[] {
  if (!slotId) return [...prev];
  const plays = code === null || code === 'pluginChainLoadUnavailable';
  const now = prev.map((i) => (plays && i.key === TOO_MANY_PLUGIN_TRACKS_KEY ? keepSilentTracks(i, names, (s) => s !== slotId) : i));
  return now.filter((i): i is CorePlaybackIssue => {
    if (i === null) return false;
    if (i.key === TOO_MANY_PLUGIN_TRACKS_KEY) return true;
    if (i.kind === 'pluginNotice' && i.slotIds.includes(slotId)) return code === null || i.code !== code;
    if (i.kind === 'clipsUnheard') return true;
    if (i.key === ZONES_ISSUE_KEY || i.key !== `${i.kind}:${slotId}`) return true;
    // S-821 red team F3: D9's advisory is not a live chain's; the core never raises it again after a resolve, so only
    // the document drops it (pruneResolvedIssues), never a code-less `pluginResolved {slotId}`
    if (code === null) return i.kind === CLIPS_UNHEARD_KIND;
    if (i.kind === code) return false;
    return !(i.kind === 'pluginNotResolved' && (i.code === undefined || i.code === code));
  });
}

/**
 * The plugin issues whose slots are all gone from the document are resolved (the plugin was removed or replaced).
 * The zones' issue is the core's to clear (its next set). Returns `issues` itself when nothing is dropped.
 */
export function pruneResolvedIssues(issues: readonly CorePlaybackIssue[], names: CoreNoticeNames): readonly CorePlaybackIssue[] {
  let changed = false;
  const keep: CorePlaybackIssue[] = [];
  for (const i of issues) {
    if (i.key === ARRANGEMENT_BUS_FX_ISSUE_KEY && i.busFx) {
      const now = pruneBusFx(i, names);
      if (now !== i) changed = true;
      if (now) keep.push(now);
      continue;
    }
    if (i.key === TOO_MANY_PLUGIN_TRACKS_KEY) {
      const now = keepSilentTracks(i, names, (id) => names.slot(id) !== null);
      if (now !== i) changed = true;
      if (now) keep.push(now);
      continue;
    }
    // S-821: the advisory holds while that slot is still the enabled head of that track with audio clips
    if (i.kind === CLIPS_UNHEARD_KIND && i.trackId && names.audioHead && names.audioHead(i.trackId) !== i.slotIds[0]) {
      changed = true;
      continue;
    }
    if (i.key === ZONES_ISSUE_KEY || i.slotIds.length === 0 || i.slotIds.some((id) => names.slot(id) !== null)) keep.push(i);
    else changed = true;
  }
  return changed ? keep : issues;
}

/**
 * S-719: the bus effects' issue without the effects the document removed or disabled (the core raises one again
 * when it comes back), named from the document now; null when none is left, the issue itself when nothing changed.
 */
function pruneBusFx(issue: CorePlaybackIssue, names: CoreNoticeNames): CorePlaybackIssue | null {
  const fx = (issue.busFx ?? []).filter((r) => r.slotId === null || (names.slot(r.slotId) !== null && names.enabled?.(r.slotId) !== false));
  const now = busFxIssue(fx, names);
  if (!now) return null;
  return fx.length === issue.busFx?.length && sameBanner(now.banner, issue.banner) ? issue : now;
}

/** The project header's one line for the held issues, or null when everything plays as saved. */
export function playbackSummary(issues: readonly CorePlaybackIssue[]): CoreProjectBanner | null {
  if (issues.length === 0) return null;
  if (issues.length === 1) return { ...issues[0].banner, sticky: false };
  return {
    severity: 'warning',
    title: `${issues.length} playback notices`,
    message: issues.map((i) => i.banner.message).join(' '),
    sticky: false,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// A render's plugin notices (D-425: the render names what it played bypassed)
// ---------------------------------------------------------------------------------------------------------------

/** One entry of a `scene.renderOnly` reply's `pluginNotices`. */
export interface CoreRenderPluginNotice {
  slotId: string;
  ownerId: string | null;
  code: string | null;
  reason: string | null;
}

/** The reply's `pluginNotices` (absent, or not a list: none). */
export function parseRenderPluginNotices(v: unknown): CoreRenderPluginNotice[] {
  if (!Array.isArray(v)) return [];
  const out: CoreRenderPluginNotice[] = [];
  for (const x of v) {
    if (x === null || typeof x !== 'object' || Array.isArray(x)) continue;
    const r = x as Record<string, unknown>;
    const slotId = str(r.slotId) ?? '';
    const code = str(r.code);
    if (!slotId && !code) continue; // it names nothing
    out.push({ slotId, ownerId: str(r.ownerId) ?? str(r.trackId), code, reason: str(r.reason) });
  }
  return out;
}

/**
 * S-860c: the render notice codes of a slot this computer could not resolve (the core's D16 refusal, scan_record
 * resolve.rs): the render played it as a pass-through, so the audio is not what a computer with the plugin renders.
 */
export const UNRESOLVED_PLUGIN_CODES: ReadonlySet<string> = new Set(['notInScanRecord', 'scanRecordAbsent', 'scanRecordInvalid', 'ambiguous']);

/** The warning code an export's report reads (arrangement-export-form.ts `warningText`: `CODE: words`). */
export const PLUGIN_BYPASSED_WARNING = 'PLUGIN_BYPASSED';

/** S-821: the warning code of a built-in the render passed the sound through (`builtinNotRendered`). */
export const BUILTIN_NOT_RENDERED_WARNING = 'BUILTIN_NOT_RENDERED';

/** S-821: the warning code of a track whose audio clips the render did not hear (`clipsDropped`). */
export const CLIPS_NOT_HEARD_WARNING = 'CLIPS_NOT_HEARD';

/** The warning code of a plugin whose present settings the render did not get in time (`pluginStateNotRead`). */
export const PLUGIN_STATE_NOT_READ_WARNING = 'PLUGIN_STATE_NOT_READ';
export const PLUGIN_STATE_NOT_READ_CODE = 'pluginStateNotRead';
/** What the render was for, so the sentence can say what to do again. */
export type RenderPurpose = 'export' | 'freeze';

/**
 * A render's plugin notices as warnings, one per slot and code (several renders of one export may name the same
 * slot). None refuses the render:
 *   - a scan code: `PLUGIN_BYPASSED: "TAL-BassLine-101" on "Bass" isn't in this Mac's plugin list (...), so the
 *     render played it bypassed, as live playback does.`
 *   - S-821 `builtinNotRendered`: `BUILTIN_NOT_RENDERED: The built-in "Reverb" on "Bass" isn't rendered by the new
 *     engine yet, so the render passed the sound through it, as live playback does. The result is approximate.`
 *   - S-821 `clipsDropped`: `CLIPS_NOT_HEARD: The audio on "Bass" isn't heard: its first plugin, ...`.
 */
export function renderPluginWarnings(notices: readonly CoreRenderPluginNotice[], names: CoreNoticeNames | null, purpose: RenderPurpose = 'export'): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const n of notices) {
    const key = `${n.slotId || (n.ownerId ?? '')}\u0000${n.code ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (n.code === BUILTIN_NOT_RENDERED_CODE) {
      out.push(`${BUILTIN_NOT_RENDERED_WARNING}: ${builtinNotRenderedSentence(n.slotId, n.ownerId, names)}`);
      continue;
    }
    if (n.code === CLIPS_UNHEARD_KIND) {
      out.push(`${CLIPS_NOT_HEARD_WARNING}: ${clipsUnheardSentence(n.slotId, n.ownerId, names, 'render')}`);
      continue;
    }
    if (n.code === PLUGIN_STATE_NOT_READ_CODE) {
      const again = purpose === 'freeze' ? 'the frozen sound. Unfreeze the track and freeze it again to include it.' : 'the file. Export again to include it.';
      out.push(`${PLUGIN_STATE_NOT_READ_WARNING}: ${capital(slotPhrase(n.slotId || null, n.ownerId, names))} did not answer in time, so the last change you made in it may be missing from ${again}`);
      continue;
    }
    if (!UNRESOLVED_PLUGIN_CODES.has(n.code ?? '')) {
      out.push(`PLUGIN_ADVISORY: ${pluginAdvisorySentence(n.slotId, n.ownerId, n.code, n.reason, names)}`);
      continue;
    }
    const { why, cure } = unresolvedWhy(n.code, n.reason);
    out.push(
      `${PLUGIN_BYPASSED_WARNING}: ${capital(slotPhrase(n.slotId, n.ownerId, names))} ${why}, so ${isInstrument(n.slotId, names) ? 'its track is silent in the render, as it is live' : 'the render played it bypassed, as live playback does'}.${cure ? ` ${cure}, then render again to include it.` : ''}`
    );
  }
  return out;
}

/** core:notices S-850: the warning code of a render whose file is digitally silent (`notices: [{kind: "renderSilent"}]`). */
export const RENDER_SILENT_WARNING = 'RENDER_SILENT';

/** The reason words of a `renderSilent` notice (render.rs `ClipTally::reason`). */
function renderSilentWhy(reason: string | null): string {
  switch (reason) {
    case 'missingSourceFiles':
      return "its audio files couldn't be loaded";
    case 'outsideRenderWindow':
      return 'its audio clips sit outside the rendered length';
    case 'altExcluded':
      return 'every audio clip was left out by its alt group';
    default:
      return 'the cause is unknown (the audio files themselves may be silent)';
  }
}

/**
 * core:notices S-850 (D-499): a render reply's worded `notices` as warnings. Only `renderSilent` today: the file was
 * written but every sample is zero although the scene asked for audio clips. Never a refusal; unknown kinds are skipped.
 */
export function renderNoticeWarnings(notices: unknown): string[] {
  if (!Array.isArray(notices)) return [];
  const out: string[] = [];
  for (const n of notices) {
    if (n === null || typeof n !== 'object' || Array.isArray(n)) continue;
    const r = n as Record<string, unknown>;
    if (r.kind !== 'renderSilent') continue;
    const count = num(r.clipCount);
    out.push(`${RENDER_SILENT_WARNING}: The render is silent${count ? ` although it has ${count} audio clip${count === 1 ? '' : 's'}` : ''}: ${renderSilentWhy(str(r.reason))}.`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// S-821: the core's S-796 D9 advisory and S-799 R5's approximate built-ins
// ---------------------------------------------------------------------------------------------------------------

/** The `notCompiled` item `what`, the render notice `code` and the held issue's kind of D9's advisory. */
export const CLIPS_UNHEARD_KIND = 'clipsDropped';

/** The render notice `code` of a built-in rendered as a pass-through (bounce.rs `BUILTIN_NOT_RENDERED`). */
export const BUILTIN_NOT_RENDERED_CODE = 'builtinNotRendered';

/**
 * D9's words: the track's first plugin takes no audio input, so its audio clips are not heard. An instrument has to
 * be a track's first plugin (the core's instrument rule), so the fix is to move it off the track.
 */
function clipsUnheardSentence(slotId: string | null, trackId: string | null, names: CoreNoticeNames | null, where: 'live' | 'render'): string {
  const track = trackId && names ? names.track(trackId) : null;
  const s = slotId && names ? names.slot(slotId) : null;
  const subject = track ? `The audio on ${quoted(track)}` : "This track's audio";
  const plugin = s ? `its first plugin, ${quoted(s.plugin)},` : 'its first plugin';
  return (
    `${subject} isn't heard${where === 'render' ? ' in the render' : ''}: ${plugin} is an instrument that takes no audio input. ` +
    'Move the instrument to a track of its own, or remove it, to hear the clips.'
  );
}

function builtinNotRenderedSentence(slotId: string, ownerId: string | null, names: CoreNoticeNames | null): string {
  const s = names ? names.slot(slotId) : null;
  const ownerTrack = ownerId && names ? names.track(ownerId) : null;
  const owner = s?.owner ?? (ownerTrack ? quoted(ownerTrack) : null);
  const what = s ? `The built-in ${quoted(s.plugin)}` : 'A built-in effect';
  return `${what}${owner ? ` on ${owner}` : ''} isn't rendered by the new engine yet, so the render passed the sound through it, as live playback does. The result is approximate.`;
}

function clipsUnheardBanner(slotId: string, trackId: string | null, names: CoreNoticeNames | null): CoreProjectBanner {
  return { severity: 'warning', title: "A track's audio isn't heard", message: clipsUnheardSentence(slotId, trackId, names, 'live'), sticky: false };
}

/** The held issues with each `clipsDropped` item of a `notCompiled` notice held (told by the notice's own toast). */
function withClipsUnheard(prev: readonly CorePlaybackIssue[], items: readonly Record<string, unknown>[], names: CoreNoticeNames | null): CorePlaybackIssue[] {
  let out = [...prev];
  for (const i of items) {
    if (i.what !== CLIPS_UNHEARD_KIND) continue;
    const slotId = str(i.slotId);
    if (!slotId) continue;
    const trackId = str(i.trackId);
    const issue: CorePlaybackIssue = { key: `${CLIPS_UNHEARD_KIND}:${slotId}`, kind: CLIPS_UNHEARD_KIND, slotIds: [slotId], banner: clipsUnheardBanner(slotId, trackId, names), ...(trackId ? { trackId } : {}) };
    out = [...out.filter((x) => x.key !== issue.key), issue];
  }
  return out;
}

/** S-844: successful preparation can carry advisories; an unknown code implies no load/playback failure. */
function pluginAdvisorySentence(slotId: string | null, ownerId: string | null, code: string | null, reason: string | null, names: CoreNoticeNames | null): string {
  const what = capital(slotPhrase(slotId, ownerId, names));
  if (code === 'inputsRefused') return `${what} plays, but does not accept the audio routed into it: it refused its audio inputs during preparation.`;
  if (code === 'prepareNoticesUnknown') return `${what}: the plugin host did not report notices for this prepared pass; current input acceptance could not be verified.`;
  return `${what}: plugin advisory${code ? ` (${code})` : ''}${reason ? `: ${reason}` : '.'}`;
}

/** S-823: suppress only the deprecated item, never unrelated compile warnings. */
export function playbackNoticeForCapabilities(notice: CoreProjectNotice, clipsUnheardSupported: boolean): CoreProjectNotice | null {
  if (!clipsUnheardSupported || notice.kind !== 'notCompiled') return notice;
  const items = notCompiledItems(notice).filter((item) => item.what !== CLIPS_UNHEARD_KIND);
  return items.length > 0 ? { ...notice, items } : null;
}

/** S-823: the set is authoritative, including an empty set; other project issues survive. */
function replaceClipsUnheard(prev: readonly CorePlaybackIssue[], value: unknown, names: CoreNoticeNames | null): PlaybackNoticeStep {
  if (!Array.isArray(value)) return { issues: [...prev], toast: null };
  const kept = prev.filter((i) => i.kind !== 'clipsUnheard' && i.kind !== CLIPS_UNHEARD_KIND);
  const next: CorePlaybackIssue[] = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const slotId = str(r.slotId);
    const trackId = str(r.trackId);
    if (!slotId) continue;
    const key = `clipsUnheard:${trackId ?? ''}:${slotId}`;
    if (next.some((i) => i.key === key)) continue;
    next.push({ key, kind: 'clipsUnheard', slotIds: [slotId], ...(trackId ? { trackId } : {}), total: num(r.count) ?? 0, banner: clipsUnheardBanner(slotId, trackId, names) });
  }
  const changed = next.filter((i) => !prev.some((old) => ((old.key === i.key && old.total === i.total) || (old.kind === CLIPS_UNHEARD_KIND && old.trackId === i.trackId && old.slotIds[0] === i.slotIds[0])) && sameBanner(old.banner, i.banner)));
  return { issues: [...kept, ...next], toast: playbackSummary(changed) };
}
