/**
 * S-483 (doc 12 §2.2 "Notices"): what the user sees for each `event.projectNotice` kind and each document mode.
 *
 * Kinds (the core on `s479-c8a`: `writer.rs`, `manifest.rs`, `control.rs`): `writeFailed`, `fellBack`, `repaired`,
 * `historyCut`, `formatNewer`, `schemaNewer`, `formatStepMismatch`, `upgraded`, `upgradeCommitFailed`, `savedAs`,
 * `sessionNewer`, `replayDiverged`, `projectInvalid`, `builtInFxStripped`, `builtInFxNotStripped`,
 * `arrangementJournalLate`. An unknown kind is informational (a newer core may add kinds).
 *
 * S-516 (core `s506-aclip` 06a3e84 N-c, `l2-package` 7a2b00e): `setAside`, `audioSourceMissing`, `checkpointFailed`
 * (the open sets aside only the edits that depend on a missing file; D-400: they wait in the project's trash until
 * the user empties it, never deleted on their own), `clipOverBudget`, `audioClipHeaderMismatch` (a composition clip
 * kept silent), `deckClonesConverted` (a deck copy an arrangement uses kept as a scene).
 *
 * S-563 (the D-468 edge app:core-notices <- core:notices, core `l2-package` 2d1245d): the open's and the writer's kinds
 * that had no words: `arrangementJournalLate {arrangementId, waitedMs}` (control.rs: an arrangement edit held past
 * its bound, refused WRITER_BUSY), `builtInFxStripped {count, slotIds, seq}` / `builtInFxNotStripped {why}`
 * (writer.rs strip on open), `sessionNewer {found, supported}` (a newer `.cache/session.json`, ignored),
 * `formatUpgradeRefused {from, why}` (manifest.rs: an older package the upgrade will not guess at, opened as a
 * reader), `mediaIndexRefused {why}` (the render index, carried unchanged), `trashUnreadable {files, why}` and
 * `importStalled {path}` (park.rs). {@link INFORMATIONAL_NOTICE_REASONS} lists the kinds ruled informational: no
 * banner, one log line naming the reason.
 *
 * Pure: no I/O. The session decides where a banner goes (toast + the binding state).
 *
 * Red team S2: the core refuses `project.saveAs` with READ_ONLY in every read-only state but two: a failed upgrade
 * commit (mode `readOnly`, why `upgradeCommitFailed`; ADR 0006 C-8a "the way out") and a failed write (its D7
 * amendment: the copy gets the changes the package did not take). So only those banners offer Save As. Recovery mode
 * names the cause and the next step the user really has.
 */

import type { CoreDocumentMode, CoreProjectNotice } from './core-project-state';
import { IDENTITY_NOTICE_KINDS, identityNoticeBanner } from './core-identity';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { isDiskFullText } from '../../shared/disk-space-message';
import { isDriveGoneText } from '../../shared/drive-gone';
import type { CoreNoticeNames } from './core-playback-notices';
import { lastPathPart } from '../../shared/path-name';

export type CoreBannerSeverity = 'error' | 'warning' | 'info';

/** The project menu's list of them, and its button. */
const BRING_BACK_LABEL = '"Bring back set-aside edits..."';
/** S-527: the project menu's action that empties a core project's trash (the core's `project.emptyTrash`). */
export const EMPTY_TRASH_ACTION_LABEL = '"Empty set-aside edits..."';

export interface CoreProjectBanner {
  severity: CoreBannerSeverity;
  title: string;
  message: string;
  /** A banner that stays until the project closes (read-only, unsaved edits); others are toasts. */
  sticky: boolean;
  /** Its toast stays until somebody closes it: what it says must not be missed. */
  untilClosed?: true;
  /** S-614: copyable details of a refusal (code, path, why) for "Copy details"; absent when there are none. */
  details?: string;
  /** Its toast has a button that shows this folder. */
  folder?: string;
  /** Its toast has a button for Save As. */
  saveAs?: true;
}

function count(v: unknown): number {
  return Array.isArray(v) ? v.length : 0;
}

/** ", from December 24, 4:05 PM", or nothing for a time that is not known. */
function savedAt(at: unknown): string {
  const when = new Date(typeof at === 'string' ? at : NaN);
  if (Number.isNaN(when.getTime())) return '';
  return `, from ${when.toLocaleString('en-US', { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
}

/** The notice of an open that went back one save, with the time of the save that is open now (`timeOf` its number). */
export function withSaveTime(n: CoreProjectNotice, timeOf: (generation: number) => string | null): CoreProjectNotice {
  if (n.kind !== 'fellBack' || typeof n.generation !== 'number') return n;
  const at = timeOf(n.generation);
  return at === null ? n : { ...n, savedAt: at };
}

/** The same notice with how many later edits the engine took from the log of edits onto that save. */
export function withLaterEdits(n: CoreProjectNotice, replayed: number | undefined): CoreProjectNotice {
  return n.kind === 'fellBack' && replayed ? { ...n, laterEdits: replayed } : n;
}

/** The same notice with the folder of the damaged save's files, when the engine kept them (in the project's trash). */
export function withKeptFolder(n: CoreProjectNotice, trash: string): CoreProjectNotice {
  return n.kind === 'fellBack' && count(n.keptAside) > 0 ? { ...n, keptIn: trash } : n;
}

function edits(n: number): string {
  return n === 1 ? '1 edit' : `${n} edits`;
}

/** Where the set-aside edits went: the trash file (`saved`), or nowhere (a read-only open cuts nothing). */
function setAsideWhere(saved: unknown): string {
  return typeof saved === 'string' && saved !== ''
    ? `They are kept in the project's trash until you empty it. Once the file is there again, ${BRING_BACK_LABEL} in the project menu puts them back.`
    : 'Nothing was removed from the project: put the file back and reopen it to restore them.';
}

/** A missing file's name for the user: the last path part, unless it is only a content hash. */
function fileLabel(ref: unknown): string {
  if (typeof ref !== 'string' || ref === '') return '';
  const base = lastPathPart(ref);
  const stem = base.replace(/\.[A-Za-z0-9]{1,5}$/, '');
  return /^(sha256[:-])?[0-9a-f]{32,}$/i.test(stem) ? '' : ` (${base})`;
}

function megabytes(bytes: unknown): string {
  const n = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : 0;
  return `${Math.round(n / (1024 * 1024))} MB`;
}

/** S-563: the last part of a path, quoted for a sentence (`"take-3.wav"`), or null. */
export function quotedFileName(ref: unknown): string | null {
  if (typeof ref !== 'string' || ref === '') return null;
  const base = lastPathPart(ref);
  return base === '' ? null : `"${base}"`;
}

/**
 * S-563: the core's notice kinds ruled informational (no banner; the session logs one line with the reason). Each is
 * either routine, already told by a more specific notice, or a moment the user has already heard and cannot act on.
 */
export const INFORMATIONAL_NOTICE_REASONS: Readonly<Record<string, string>> = {
  // ADR 0006 C-7 amendment 3 (writer.rs): after a Save As that replaced a project, the old one is deleted.
  replacedRemoved: 'routine: the project a Save As replaced was deleted, as the user confirmed; only a failed delete is told (replaceLeftover)',
  deckClonesStripped:
    'routine: leftover performance-deck copies are removed at every open, as the legacy engine did silently (one kept for an arrangement is told by deckClonesConverted)',
  memoryPressureLevel:
    "the macOS memory level moves often; only its effect is told (memoryPressure, once per critical episode, when audio is moved to disk)",
  pressureUnreadable: "the engine cannot read macOS's memory level, so it does not react to memory pressure; nothing for the user to do (sent once)",
  handbackStateLate:
    'a bus effect edit made while the arrangement played reached the scenes a moment late at the hand-back; the moment has passed and nothing is lost',
  // core:notices S-925 (play.rs, in the 6.0.1 core b2542bea): the queued scene switch's timing, told as it happens.
  chainJoinDeferred:
    "an edit to the playing scene's plugin chains while a scene switch was queued: the chains that loaded wait for the switch's boundary instead of joining at once; the switch itself lands on time",
  switchLate:
    'a re-armed scene switch on the scene deck landed after its boundary (count is how many so far); the moment has passed and the new scene plays',  // S-866 (rec_store.rs, ADR 0010 S-866 amendment): what the recording store's open settled by itself (a torn tail
  // sealed, a temp file quarantined, a retired session's record deleted, ...), told once per open as `{items}`.
  recStoreAutoResolved:
    'the recording store tidied itself when it opened (its items say what); no recorded audio was removed and nothing is left for the user to do',
};

/** S-516: the name a converted deck copy has: the core renames `perf_<source>` to `<source> (deck)`. */
export function convertedSceneName(name: string): string {
  return name.startsWith('perf_') ? `${name.slice('perf_'.length)} (deck)` : name;
}

/**
 * S-516: `deckClonesConverted {sceneIds, why}` names no scene; the session adds `names` from the held document (a
 * snapshot from before the rename still says `perf_<source>`: it is read as the converted name). Pure.
 */
export function withConvertedSceneNames(n: CoreProjectNotice, nameOf: (sceneId: string) => string | null): CoreProjectNotice {
  if (n.kind !== 'deckClonesConverted' || Array.isArray(n.names) || !Array.isArray(n.sceneIds)) return n;
  const names = n.sceneIds.map((id) => (typeof id === 'string' ? nameOf(id) : null)).filter((x): x is string => typeof x === 'string' && x !== '');
  return names.length > 0 ? { ...n, names: names.map(convertedSceneName) } : n;
}

/** S-860c: the `projectNotice` kind of a render through a plugin this computer could not resolve (core #113, #114). */
export const STEM_PLUGIN_UNAVAILABLE_KIND = 'stemPluginUnavailable';

/** A slot's display name fit for a sentence, or null (the resolver's 'Plugin' placeholder, or what reads as an id). */
function pluginLabel(name: string | null | undefined): string | null {
  if (typeof name !== 'string') return null;
  const t = name.trim();
  if (t === '' || t === 'Plugin' || /^[0-9a-f-]{16,}$/i.test(t)) return null;
  return t;
}

/**
 * S-860c: `stemPluginUnavailable {mediaKind, sceneId, trackId, recipe, slots: [{slotId, ownerId, code}]}` (a registered
 * stem/edge render that registered nothing, core #113) or `{cache: "sceneRender", sceneId, recipe, slots}` (a scene
 * render the render cache did not record, #114) names no track, scene or plugin: the session adds `trackName` (the
 * track form), `sceneName` (the scene-cache form, or a track form whose track is unknown), `pluginNames` (each slot's
 * plugin, distinct) and `unnamedPlugins` (slots whose plugin has no name) from the held document. Pure.
 */
export function withStemPluginNames(n: CoreProjectNotice, names: CoreNoticeNames | null, sceneName: (sceneId: string) => string | null): CoreProjectNotice {
  if (n.kind !== STEM_PLUGIN_UNAVAILABLE_KIND || Array.isArray(n.pluginNames)) return n;
  const trackName = typeof n.trackId === 'string' && n.trackId !== '' && names ? names.track(n.trackId) : null;
  const scene = typeof n.sceneId === 'string' && n.sceneId !== '' ? sceneName(n.sceneId) : null;
  const pluginNames: string[] = [];
  let unnamedPlugins = 0;
  const seen = new Set<string>();
  for (const s of Array.isArray(n.slots) ? n.slots : []) {
    const slotId = s && typeof s === 'object' && typeof (s as Record<string, unknown>).slotId === 'string' ? ((s as Record<string, unknown>).slotId as string) : null;
    if (slotId !== null && seen.has(slotId)) continue;
    if (slotId !== null) seen.add(slotId);
    const label = slotId !== null && names ? pluginLabel(names.slot(slotId)?.plugin) : null;
    if (label === null) unnamedPlugins += 1;
    else if (!pluginNames.includes(label)) pluginNames.push(label);
  }
  return {
    ...n,
    ...(trackName ? { trackName } : {}),
    ...(scene ? { sceneName: scene } : {}),
    pluginNames,
    unnamedPlugins,
  };
}

/** The missing plugins for a sentence (`"Serum"`, `"Serum" and another plugin`, `a plugin`) and their count. */
function missingPluginsPhrase(n: CoreProjectNotice): { what: string; many: boolean; known: boolean } {
  const named = Array.isArray(n.pluginNames) ? n.pluginNames.filter((x): x is string => typeof x === 'string' && x !== '') : [];
  const slots = Array.isArray(n.slots) ? n.slots.length : 0;
  const unnamed = typeof n.unnamedPlugins === 'number' && Number.isFinite(n.unnamedPlugins) ? n.unnamedPlugins : Array.isArray(n.pluginNames) ? 0 : slots;
  const quoted = named.map((x) => `"${x}"`);
  const rest = unnamed === 1 ? (named.length > 0 ? 'another plugin' : 'a plugin') : unnamed > 1 ? (named.length > 0 ? `${unnamed} other plugins` : `${unnamed} plugins`) : null;
  const parts = rest ? [...quoted, rest] : quoted;
  if (parts.length === 0) return { what: 'a plugin', many: false, known: false };
  const what = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return { what, many: named.length + unnamed > 1, known: named.length > 0 && unnamed === 0 };
}

function stemPluginUnavailableBanner(n: CoreProjectNotice): CoreProjectBanner {
  const { what, many, known } = missingPluginsPhrase(n);
  const isnt = many ? "which aren't" : "which isn't";
  const cure = known ? what : many ? 'those plugins' : 'that plugin';
  const trackName = typeof n.trackName === 'string' && n.trackName !== '' ? n.trackName : null;
  const sceneName = typeof n.sceneName === 'string' && n.sceneName !== '' ? n.sceneName : null;
  const message =
    n.cache === 'sceneRender'
      ? `${sceneName ? `The scene "${sceneName}"` : 'A scene'} was rendered without ${what}, ${isnt} available here, so the render wasn't kept for reuse. Open the project on a computer with ${cure} to render it fully.`
      : `${trackName ? `"${trackName}"` : sceneName ? `A track in "${sceneName}"` : 'A track'} was rendered without ${what}, ${isnt} available here, so the render wasn't saved as up to date. Open the project on a computer with ${cure} to render it fully.`;
  return { severity: 'warning', title: many ? 'Plugins are missing on this computer' : 'A plugin is missing on this computer', message, sticky: false };
}

function deckClonesConvertedBanner(n: CoreProjectNotice): CoreProjectBanner {
  const names = Array.isArray(n.names) ? n.names.filter((x): x is string => typeof x === 'string' && x !== '') : [];
  const message =
    names.length === 1
      ? `"${names[0]}" was kept as a scene because an arrangement uses it.`
      : names.length > 1
        ? `${names.map((x) => `"${x}"`).join(', ')} were kept as scenes because an arrangement uses them.`
        : 'A performance-deck copy was kept as a scene because an arrangement uses it.';
  return { severity: 'info', title: 'Deck copy kept as a scene', message, sticky: false };
}

function headerMismatchMessage(n: CoreProjectNotice): string {
  const num = (v: unknown): string => (typeof v === 'number' && Number.isFinite(v) ? String(v) : '?');
  if (n.field === 'rate') {
    return `An audio clip is silent: its file's sample rate (${num(n.found)} Hz) is not the one the clip was made with (${num(n.stored)} Hz). It stays silent rather than play out of time.`;
  }
  if (n.field === 'frames') {
    return `An audio clip is silent: its file is shorter than the clip (${num(n.found)} of ${num(n.stored)} sample frames). It stays silent rather than play out of place.`;
  }
  return "An audio clip is silent: its file doesn't match what the clip recorded about it. It stays silent rather than play out of place.";
}

// ---------------------------------------------------------------------------------------------------------------
// S-614 (S-588 D7 refused vs failed, S-574b item 2, S-621): a commit the package REFUSED (nothing written; the cause
// is in the document, ADR 0002 A10 `RefusalCode`) is told apart from a write that FAILED (I/O). Rulings: #4, #21, #26.
// ---------------------------------------------------------------------------------------------------------------

/** S-614: a notice (or reply) that names a refusal: `refused: true` with the A10 `code` (UPPER_SNAKE). */
export function isRefusal(n: Readonly<Record<string, unknown>>): boolean {
  return n.refused === true;
}

function refusalCode(n: Readonly<Record<string, unknown>>): string | null {
  return typeof n.code === 'string' && n.code !== '' ? n.code : null;
}

/**
 * S-614: what the refused commit's cause is, in words, by code (A10's codes; an unknown code names itself). `path` is
 * the package-relative file the refusal names (a blob, a stale ref), shown by its last part.
 */
export function refusalCause(code: string | null, refPath: unknown): string {
  const file = quotedFileName(refPath);
  switch (code) {
    case 'BLOB_MISSING':
      return `a file the project uses is missing${file ? ` (${file})` : ''}`;
    case 'BLOB_CORRUPT':
      return `a file the project uses is damaged${file ? ` (${file})` : ''}: its contents don't match what was saved, or the storage may be damaged`;
    case 'BLOB_PATH_INVALID':
    case 'PATH_NOT_TRUTH_FILE':
      return `the project names a file in a place it can't be saved from${file ? ` (${file})` : ''}`;
    case 'STALE_STATE_NOT_BLOB':
      return "a plugin's saved state points at something that isn't a saved file";
    case 'MEDIA_STEM_UNLISTED':
      return 'a render the project names is not in its list of renders';
    case 'ARRANGEMENT_READ_ONLY':
    case 'ARRANGEMENT_SHAPE':
    case 'CARRIED_LOG_MOVED':
    case 'CARRIED_NOT_OPENED':
      return "an arrangement in the project can't be saved as it is";
    case 'FORMAT_FLOOR':
      return 'the project needs a newer project format than this build can write';
    case 'LOG_SEQ':
    case 'REMOVED_LOG_PENDING_COMPACTION':
      return "the project's edit history is out of step with what was saved";
    case 'UNREPRESENTABLE':
      return 'part of the project could not be written in the project format';
    case 'FILE_HELD':
      return `another program is using the project's files${file ? ` (${file})` : ''}`;
    default:
      return code ? `the project refused the save (${code})` : 'the project refused the save';
  }
}

/**
 * S-614 (mgmt NIT): the kept edits replay at the next open only once the cause is gone; otherwise the open sets them
 * aside into the project's trash (NC5/NC6). `them` is the pronoun the sentence needs.
 */
function replayCondition(code: string | null, them: 'it' | 'they'): string {
  const once = code === 'BLOB_MISSING' || code === 'BLOB_CORRUPT' ? 'once the file is back' : 'once the cause is fixed';
  return `${once}; otherwise ${them === 'it' ? 'it is' : 'they are'} set aside and kept in the trash`;
}

/** S-614: the next step for a refused cause (what the user can change in the document). */
function refusalCure(code: string | null): string {
  switch (code) {
    case 'BLOB_MISSING':
      return 'Put the file back where it was, or undo or remove what uses it';
    case 'BLOB_CORRUPT':
      return 'Import the original file again, or undo or remove what uses it';
    case 'FILE_HELD':
      return 'Close the program that uses them, or save again in a moment';
    default:
      return 'Undo the last change, or remove what the reason names';
  }
}

function unsavedCountOf(n: CoreProjectNotice): number {
  if (typeof n.unsavedCount === 'number' && Number.isFinite(n.unsavedCount)) return n.unsavedCount;
  return count(n.unsaved);
}

/** S-614: the copyable details of a refusal (code, path, why), for "Copy details". */
export function refusalDetails(n: Readonly<Record<string, unknown>>): string {
  const parts: string[] = [];
  if (typeof n.code === 'string' && n.code !== '') parts.push(`code: ${n.code}`);
  if (typeof n.path === 'string' && n.path !== '') parts.push(`path: ${n.path}`);
  if (typeof n.why === 'string' && n.why !== '') parts.push(`why: ${n.why}`);
  return parts.join('\n');
}

const FILE_HELD_WORDS =
  "Another program is using this project's files, for example a virus scanner. Your changes are kept, and the next save tries again. To save now, use Save As.";

function fileHeldClosed(name: string, k: number): string {
  return `${name} closed without a last save: another program was using its files, for example a virus scanner. ${k > 0 ? `${edits(k)} ${k === 1 ? 'is' : 'are'}` : 'Your last changes are'} kept and will be there when you open it again.`;
}

/**
 * Windows: a file of the project is held open by another program (`FILE_HELD`), so the save changed nothing. Nothing in
 * the project is wrong, the edits are kept, and the next save tries again. `ended`: the project closed that way.
 */
function fileHeldBanner(n: CoreProjectNotice, k: number): CoreProjectBanner {
  if (n.ended === true) {
    const name = typeof n.projectName === 'string' && n.projectName !== '' ? `"${n.projectName}"` : 'The project you closed';
    return {
      severity: 'warning',
      title: 'Closed without a last save',
      message: fileHeldClosed(name, k),
      sticky: false,
      details: refusalDetails(n),
    };
  }
  return {
    severity: 'warning',
    title: 'Not saved yet',
    message: FILE_HELD_WORDS,
    sticky: true,
    details: refusalDetails(n),
  };
}

/**
 * S-614 (S-588 S3, S8): `commitRefused {op, code, path, why, generation, unsaved, unsavedCount, ended?}`. The project
 * stays WRITABLE (not a read-only banner): the edits are kept on disk and replay at the next open, but no save lands
 * until the cause is cured. It clears at the next `projectCommitted`. `ended: true` is a refusal of a project that
 * has closed: the app adds `projectName` (the closed project's name).
 */
function commitRefusedBanner(n: CoreProjectNotice): CoreProjectBanner {
  const code = refusalCode(n);
  const cause = refusalCause(code, n.path);
  const k = unsavedCountOf(n);
  if (code === 'FILE_HELD') return fileHeldBanner(n, k);
  if (n.ended === true) {
    const name = typeof n.projectName === 'string' && n.projectName !== '' ? `"${n.projectName}"` : 'The project you closed';
    return {
      severity: 'warning',
      title: 'Closed without saving',
      message: `${name} closed with ${k > 0 ? edits(k) : 'edits'} that could not be saved: ${cause}. Nothing is lost: ${k === 1 ? 'it is' : 'they are'} kept and replay${k === 1 ? 's' : ''} the next time you open it, ${replayCondition(code, k === 1 ? 'it' : 'they')}. When you do: ${refusalCure(code).toLowerCase()}.`,
      sticky: false,
      details: refusalDetails(n),
    };
  }
  return {
    severity: 'warning',
    title: "Changes aren't being saved",
    message: `The last ${k > 1 ? `${k} edits` : 'changes'} could not be saved: ${cause}. Nothing is lost and you can keep working: every edit is kept and replays the next time the project opens, ${replayCondition(code, 'they')}. ${refusalCure(code)}; saving starts again by itself.`,
    sticky: true,
    details: refusalDetails(n),
  };
}

/**
 * S-614 (S-574b ruling (b), S-621 CC3): a refused NC5 checkpoint opens WRITABLE with the skips pending:
 * `checkpointDeferred {refused, code, path, why, saved, landed}`. `landed: false` (at the open): the next change makes
 * the skips permanent; the originals are in `saved`, and restoring the file now then reopening applies them.
 * `landed: true` (once, at the first change): the skips are final.
 */
function checkpointDeferredBanner(n: CoreProjectNotice): CoreProjectBanner {
  const saved = typeof n.saved === 'string' && n.saved !== '' ? n.saved : null;
  const where = saved ? `the originals are kept in ${saved}` : "the originals are kept in the project's trash";
  const cause = refusalCause(refusalCode(n), n.path);
  if (n.landed === true) {
    return {
      severity: 'info',
      title: 'Set-aside edits are now final',
      message: `The edits set aside when this project opened are now final: ${where} until you empty the trash (${EMPTY_TRASH_ACTION_LABEL} in the project menu). Once the missing file is there again, ${BRING_BACK_LABEL} puts them back.`,
      sticky: false,
      details: refusalDetails(n),
    };
  }
  return {
    severity: 'warning',
    title: 'Some edits set aside',
    message: `Some edits could not be restored on open (${cause}) and are set aside. You can keep working, but the next change makes the skips permanent; ${where}. To get them back instead, restore the missing file now and reopen the project before you change anything.`,
    sticky: true,
    details: refusalDetails(n),
  };
}

/** S-614: a refused open-time commit's read-only words (never Save As: the copy refuses the same value, KI-S574-open). */
function refusedOpenMessage(what: string, n: CoreProjectNotice): string {
  const code = refusalCode(n);
  const cure =
    code === 'BLOB_MISSING'
      ? 'Put the missing file back where it was'
      : code === 'BLOB_CORRUPT'
        ? 'Replace the damaged file with a good copy'
        : 'Fix what the details name (Copy details)';
  return `${what}: ${refusalCause(code, n.path)}. It opened read-only so nothing is lost; Save As can't get around this, because the copy would be refused for the same reason. ${cure}, then reopen the project.`;
}

/** S-614: a failed (I/O) open-time commit's words: the write-failure wording. */
function failedOpenMessage(what: string, n: CoreProjectNotice): string {
  const why = typeof n.why === 'string' && n.why !== '' ? ` (${n.why})` : '';
  return `${what}: a write failed${why}. It opened read-only so nothing is lost: fix the cause (for example free up disk space), then reopen the project.`;
}

/** The banner for one notice, or null for a notice the user need not see. */
export function noticeBanner(n: CoreProjectNotice): CoreProjectBanner | null {
  switch (n.kind) {
    case 'insideStudio':
      return {
        severity: 'warning',
        title: 'The next update deletes this project',
        message: `It is in the folder that ${APP_DISPLAY_NAME} is installed in, and every update empties that folder. Save As… keeps the song: choose another folder.`,
        sticky: true,
        untilClosed: true,
        saveAs: true,
      };
    case 'commitRefused':
      return commitRefusedBanner(n);
    case 'checkpointDeferred':
      return checkpointDeferredBanner(n);
    case 'writeFailed': {
      const edits = count(n.unsaved);
      const gone = n.driveGone === true || isDriveGoneText(n.why, process.platform);
      const cause = gone ? DRIVE_GONE : writeFailedCause(n.why);
      const kept = edits === 0 ? '' : ` ${edits === 1 ? 'Your last change is' : `Your last ${edits} changes are`} still here, but not saved.`;
      return {
        severity: 'error',
        title: "Changes can't be saved",
        message: `${cause}.${kept} ${gone
          ? n.retryable === true
            ? `${BRING_BACK}: Lab tries to save every few seconds.`
            : `${BRING_BACK}, then use Save As… before you close this project: the copy gets every change and you can go on working in it.`
          : n.retryable === true
            ? 'Lab tries again every few seconds. Or use Save As… and choose another place: the copy gets every change and you can go on working in it.'
            : 'Before you close this project, use Save As… and choose a place with free space: the copy gets every change and you can go on working in it.'} Until then nothing more can be changed here.`,
        sticky: true,
      };
    }
    case 'upgradeCommitFailed':
      // S-614 (S-588 S9, S-574b ruling (a)): refused = read-only with no way out through Save As (+ Copy details);
      // failed (I/O) = the write-failure words, and Save As may still write an upgraded copy (ADR 0006 C-8a).
      if (isRefusal(n)) {
        return { severity: 'error', title: 'Opened read-only', message: refusedOpenMessage("This project could not be upgraded to the current format", n), sticky: true, details: refusalDetails(n) };
      }
      return {
        severity: 'error',
        title: 'Opened read-only',
        message: `${failedOpenMessage('This project could not be upgraded to the current format', n)} Save As writes an upgraded copy.`,
        sticky: true,
      };
    case 'formatStepMismatch':
      return {
        severity: 'warning',
        title: 'Opened read-only',
        message: `This project was saved by a different build of ${APP_DISPLAY_NAME} whose format this one cannot write.`,
        sticky: true,
      };
    case 'formatNewer':
    case 'schemaNewer':
      return {
        severity: 'warning',
        title: 'Opened read-only',
        message: `This project was made by a newer version of ${APP_DISPLAY_NAME}.`,
        sticky: true,
      };
    case 'projectInvalid':
      // One arrangement was refused; the song around it is open and can be changed.
      if (typeof n.arrangementId === 'string') {
        return {
          severity: 'error',
          title: 'An arrangement cannot be changed',
          message: 'Part of it could not be read, so it is kept as it is. Everything else in this project can be changed.',
          sticky: true,
        };
      }
      return {
        severity: 'error',
        title: 'Opened read-only',
        message: 'Part of this project could not be read, so it opened read-only to keep it safe.',
        sticky: true,
      };
    case 'fellBack':
      return {
        severity: 'warning',
        title: 'The last save was damaged',
        message: `The last save of this project was damaged. ${APP_DISPLAY_NAME} opened the one before it${savedAt(n.savedAt)}${typeof n.laterEdits === 'number' ? `, and brought back ${n.laterEdits === 1 ? '1 edit' : `${n.laterEdits} edits`} made after it` : ''}. Look whether your last changes are there.${count(n.keptAside) > 0 ? " What could be copied of the damaged save is in the project's trash folder for 30 days, or until you empty the trash." : ''}`,
        sticky: false,
        untilClosed: true,
        ...(typeof n.keptIn === 'string' ? { folder: n.keptIn } : {}),
      };
    case 'repaired':
      // Nothing was damaged here: the drive did not answer for the last save, and the project is open as it was saved.
      if (/could not be confirmed on the disk/.test(String(n.why))) {
        return { severity: 'warning', title: 'Last save not confirmed', message: 'The disk did not confirm the last save before the project was closed unexpectedly. The next save tries again. If this comes back, save the project on another disk.', sticky: false };
      }
      return { severity: 'info', title: 'Project repaired', message: 'A damaged part of the project was repaired on open.', sticky: false };
    case 'replaceUnfinished': {
      // Windows: a Save As that replaced a project was cut off between its two renames. `{path, restored, why, folders}`.
      const name = String(n.path ?? '').split(/[\\/]/).pop()?.replace(/\.sasproject$/i, '') || 'a project';
      if (n.restored === true) {
        return { severity: 'info', title: 'An earlier project is back', message: `Replacing "${name}" did not finish the last time, so the project that was there is back under its name.`, sticky: false };
      }
      const folders = Array.isArray(n.folders) ? n.folders.filter((folder): folder is string => typeof folder === 'string') : [];
      return {
        severity: 'warning',
        title: 'A project was not put back',
        message: `Replacing "${name}" did not finish, and the project that was there is not back under its name yet.${folders.length > 0 ? ` Nothing was deleted. It is in: ${folders.join(', ')}.` : ''} ${APP_DISPLAY_NAME} tries again the next time it starts.`,
        sticky: true,
      };
    }
    case 'historyCut':
      return { severity: 'info', title: 'Undo history shortened', message: 'Older undo steps could not be read and were dropped.', sticky: false };
    case 'replayDiverged':
      return { severity: 'warning', title: 'Recent edits not restored', message: 'Some edits made before the last close could not be replayed.', sticky: false };
    case 'upgraded':
      return { severity: 'info', title: 'Project upgraded', message: 'This project was upgraded to the current format.', sticky: false };
    case 'setAside': {
      // N-c: `{seq, saved, why, skipped: [seq]}` (some edits skipped, the rest kept) or `{seq, why, saved}` (the
      // replay stopped at seq: that edit and the ones after it set aside).
      const n2 = count(n.skipped);
      return {
        severity: 'warning',
        title: 'Some edits set aside',
        message:
          n2 > 0
            ? `${edits(n2)} from the last session could not be restored on open and ${n2 === 1 ? 'was' : 'were'} set aside; the rest were kept. ${setAsideWhere(n.saved)}`
            : `The last session's edits from one point on could not be restored on open and were set aside. ${setAsideWhere(n.saved)}`,
        sticky: false,
      };
    }
    case 'audioSourceMissing': {
      // N-c: `{ref, seq, skipped: [{seq, why}], saved}`, or the stop form `{ref, seq, why}`.
      const n2 = count(n.skipped);
      const what =
        n2 > 0
          ? `${edits(n2)} that use${n2 === 1 ? 's' : ''} it ${n2 === 1 ? 'was' : 'were'} set aside`
          : 'the edits from the first one that uses it on were set aside';
      return {
        severity: 'warning',
        title: 'Audio file missing',
        message: `An audio file this project uses is missing on disk${fileLabel(n.ref)}, so ${what}. ${setAsideWhere(n.saved)}`,
        sticky: false,
      };
    }
    case 'checkpointFailed':
      // S-614 (S-574b ruling (b) when not deferrable, S-621 CC4): refused = read-only, the cause named by code;
      // failed (I/O) = the write-failure words.
      if (isRefusal(n)) {
        return {
          severity: 'error',
          title: 'Opened read-only',
          message: refusedOpenMessage('Some edits could not be restored, and the project could not be updated to set them aside', n),
          sticky: true,
          details: refusalDetails(n),
        };
      }
      return {
        severity: 'error',
        title: 'Opened read-only',
        message: failedOpenMessage('Some edits could not be restored (a file they use is missing), and the project could not be updated to set them aside', n),
        sticky: true,
      };
    case 'reidentifyFailed':
      // S-614 (S-574b item 1, ruling (c)): refused = read-only by code; otherwise the identity module's words.
      if (isRefusal(n)) {
        return { severity: 'error', title: 'Opened read-only', message: refusedOpenMessage('This copy could not be given its own identity', n), sticky: true, details: refusalDetails(n) };
      }
      return identityNoticeBanner(n);
    case 'trashLarge': {
      // S-527 (gc.rs TRASH_NOTICE_BYTES, 1 GiB): `{bytes, tails}`. It offers the remover (D-400: never automatic).
      const tails = typeof n.tails === 'number' && Number.isFinite(n.tails) ? n.tails : 0;
      const sets = tails > 0 ? ` (${tails === 1 ? '1 set' : `${tails} sets`} of set-aside edits)` : '';
      return {
        severity: 'warning',
        title: "The project's trash is large",
        message: `This project's trash holds ${megabytes(n.bytes)}${sets}. To free the space, choose ${EMPTY_TRASH_ACTION_LABEL} in the project menu; nothing is deleted until you confirm.`,
        sticky: false,
      };
    }
    case 'clipOverBudget': {
      // AC8: `{clipIds, unwiredBytes, budget}`, once per change of the set; an empty set: every clip plays again.
      const n2 = count(n.clipIds);
      if (n2 === 0) return null;
      return {
        severity: 'warning',
        title: 'Some audio clips are silent',
        message: `${n2 === 1 ? '1 audio clip' : `${n2} audio clips`} won't play live: the project's audio is over the playback memory budget (${megabytes(n.budget)}). Renders and bounces still include ${n2 === 1 ? 'it' : 'them'}.`,
        sticky: false,
      };
    }
    case 'audioClipHeaderMismatch':
      // AC8 / D8: `{clipId, field: 'rate' | 'frames', stored, found}`.
      return { severity: 'warning', title: 'An audio clip is silent', message: headerMismatchMessage(n), sticky: false };
    case 'deckClonesConverted':
      // R2-S2: `{kind, sceneIds, why}` (+ `names`, added by the app): a deck copy an arrangement uses, kept as a scene.
      return deckClonesConvertedBanner(n);
    case 'deckClonesNotStripped':
      // S-507 (D-378): `{kind, sceneIds, why}`: the core kept performance-deck copies an arrangement uses.
      return { severity: 'info', title: 'Performance-deck copies kept', message: 'Some performance-deck copies were kept because an arrangement uses them.', sticky: false };
    case 'formatUpgradeRefused':
      // S-563 (manifest.rs): `{from, why}`; the package is opened as a reader, untouched.
      return {
        severity: 'warning',
        title: 'Opened read-only',
        message:
          `This project was saved by an older version of ${APP_DISPLAY_NAME} and holds something the upgrade doesn't know how to convert, so it opened read-only: nothing in it was changed.`,
        sticky: true,
      };
    case 'captureHashMismatch':
      // S-866 K5c2b (attach.rs `on_hash`): `{sid, chunkIndex, clipId, blobSha, captureHash}`: a clip attached from a
      // recorded chunk holds audio that differs from what was captured. The clip plays as it is; the take stays in the
      // recording store until the chunk is discarded or the difference accepted (K6b `acceptHashMismatch`).
      return {
        severity: 'warning',
        title: "A recorded clip doesn't match its recording",
        message: `The audio of a clip made from a recording${typeof n.chunkIndex === 'number' && Number.isFinite(n.chunkIndex) ? ` (part ${n.chunkIndex})` : ''} differs from what was recorded. The clip plays as it is. The recording is kept until that part is either accepted as the clip has it or discarded.`,
        sticky: false,
      };
    case 'recordedClipsRemoved': {
      // S-866 K1-L5 (freeze.rs, ADR 0010 S-866 amendment 8.3): `{clips: [{sid, chunkIndex, clipId}]}`: a freeze swap
      // removed recorded clips from the track it froze (the frozen audio plays them). Their takes go back to pending in
      // the recording store, kept until attached again or discarded.
      const k = count(n.clips);
      return {
        severity: 'info',
        title: 'Recorded clips frozen',
        message: `Freezing the track replaced ${k === 1 ? '1 recorded clip' : `${k > 0 ? k : 'its'} recorded clips`} with the frozen audio, which sounds the same. The original ${k === 1 ? 'recording is' : 'recordings are'} kept and can be added to a track again or discarded.`,
        sticky: false,
      };
    }
    case STEM_PLUGIN_UNAVAILABLE_KIND:
      // S-860c (render.rs, core #113 / #114, D-860): a render through a plugin this computer could not resolve played
      // it as a pass-through: a registered stem/edge registered nothing, a cached scene render was not recorded.
      return stemPluginUnavailableBanner(n);
    case 'arrangementJournalLate':
      // S-563 (control.rs `tick_arrangements`): `{arrangementId, waitedMs}`; the request failed WRITER_BUSY, no line.
      // Red team (4): the app re-sends a WRITER_BUSY batch exactly (core-intent-batch.ts INTENT_BATCH_RESEND_CODES), so
      // the change is being retried, never lost: the user is told it is slow, not asked to redo it.
      return {
        severity: 'info',
        title: 'Saving an arrangement change',
        message: `Saving an arrangement change is taking longer than usual${typeof n.waitedMs === 'number' && Number.isFinite(n.waitedMs) ? ` (${Math.round(n.waitedMs / 1000)} s so far)` : ''}. It is being retried; there is nothing to do.`,
        sticky: false,
      };
    case 'builtInFxStripped': {
      // S-563 (writer.rs `strip_built_in_fx`): `{count, slotIds, seq}`, as C++ strips them at every load.
      const k = typeof n.count === 'number' && Number.isFinite(n.count) ? n.count : count(n.slotIds);
      return {
        severity: 'info',
        title: 'Retired effects removed',
        message: `${k === 1 ? '1 retired built-in effect was' : `${k} retired built-in effects were`} removed from this project when it opened, as ${APP_DISPLAY_NAME} does for every project. Your other effects are unchanged.`,
        sticky: false,
      };
    }
    case 'builtInFxNotStripped':
      // S-563 (writer.rs `strip_on_open`): `{why}`; the effects stay in the document and pass the sound through.
      return {
        severity: 'info',
        title: 'Retired effects kept',
        message: "This project still holds retired built-in effects that couldn't be removed when it opened. They pass the sound through unchanged.",
        sticky: false,
      };
    case 'sessionNewer':
      // S-563 (writer.rs): `{found, supported}`; `.cache/session.json` (deck scenes, deck mute, loop range) ignored.
      return {
        severity: 'info',
        title: 'Playback setup not restored',
        message: `Which scenes were on the decks, the deck mutes and the loop range were saved by a newer version of ${APP_DISPLAY_NAME}, so they start fresh. The project's music is unchanged.`,
        sticky: false,
      };
    case 'mediaIndexRefused':
      // S-563 (writer.rs): `{why, flagged}`; the render index is carried unchanged, never dropped.
      return {
        severity: 'info',
        title: 'Saved renders not reused',
        message: "The list of this project's saved renders couldn't be read, so renders may be made again when needed. Nothing in the project is lost.",
        sticky: false,
      };
    case 'trashUnreadable': {
      // S-563 (park.rs `gc_done`): `{files, why}`, once per open per file; GC releases nothing while one is unreadable.
      const k = count(n.files);
      return {
        severity: 'warning',
        title: "The project's trash can't be read",
        message: `${k === 1 ? '1 file' : `${k > 0 ? k : 'Some'} files`} of set-aside edits in the project's trash can't be read in full, so unused audio isn't cleaned up until ${k === 1 ? 'it' : 'they'} can be. Check the project folder's permissions. Nothing is deleted.`,
        sticky: false,
      };
    }
    case 'importStalled': {
      // S-563 (park.rs): `{path}`, once per stalled copy; the copy keeps running.
      const name = quotedFileName(n.path);
      return {
        severity: 'warning',
        title: 'Import seems stuck',
        message: `Copying ${name ?? 'a file'} into the project hasn't moved for a while. It keeps trying; if it stays stuck, check the drive the file is on.`,
        sticky: false,
      };
    }
    case 'replaceLeftover': {
      // ADR 0006 C-7 amendment 3 (writer.rs): `{path, leftover, why}`. The Save As worked; the delete of the project
      // it replaced did not finish. The engine tries again later; the folder is named so nothing is left in silence.
      const left = typeof n.leftover === 'string' && n.leftover !== '' ? n.leftover : null;
      return {
        severity: 'warning',
        title: "The replaced project wasn't fully deleted",
        message: `Your project is saved and open. The project it replaced could not be fully deleted${left ? `, and what is left is in the hidden folder ${left}` : ''}. It is removed later on its own; nothing else is affected.`,
        sticky: false,
      };
    }
    case 'sideFilesRolledBack':
      return {
        severity: 'warning',
        title: 'Project restored',
        message: 'The last save was incomplete: the project journal and arrangement lyrics opened as they were at the save before it.',
        sticky: false,
      };
    default:
      // S-496 (D32): the identity notices (reidentified, reidentifyFailed, identityUnavailable, ...).
      return IDENTITY_NOTICE_KINDS.has(n.kind) ? identityNoticeBanner(n) : null;
  }
}

/** The sticky banner for a read-only document mode, or null when writable. */
export function modeBanner(mode: CoreDocumentMode, why: string | null): CoreProjectBanner | null {
  if (mode === 'readWrite') return null;
  if (mode === 'reader') {
    return { severity: 'warning', title: 'Opened read-only', message: `This project was made by a newer version of ${APP_DISPLAY_NAME}.`, sticky: true };
  }
  if (mode === 'recovery') {
    return {
      severity: 'error',
      title: 'Opened read-only (recovery)',
      message: 'This project could not be opened normally, so it opened read-only to keep it safe. Nothing in it can be changed.',
      sticky: true,
    };
  }
  return {
    severity: 'error',
    title: 'Opened read-only',
    message: why ? `This project can't be changed (${why}).` : "This project can't be changed.",
    sticky: true,
  };
}

/** The notice kinds that describe a read-only document: cleared when the document becomes writable (red team S3). */
export const READ_ONLY_NOTICE_KINDS: ReadonlySet<string> = new Set([
  'insideStudio', // where the source lies, not the copy
  'writeFailed',
  'upgradeCommitFailed',
  'formatNewer',
  'schemaNewer',
  'formatStepMismatch',
  'projectInvalid',
  'reidentifyFailed',
  'checkpointFailed',
  'formatUpgradeRefused',
]);

/**
 * S-614 (S-588 S3): the notice kinds that describe a refusal of a WRITABLE project: cleared by the next
 * `projectCommitted` (and by a Save As that lands: the copy committed). `commitRefused {ended: true}` is about a
 * closed project and is never kept on the open one.
 */
export const COMMIT_CLEARED_NOTICE_KINDS: ReadonlySet<string> = new Set(['commitRefused']);

/**
 * S-516: the banners of an open's notices, in order. A `setAside` that an `audioSourceMissing` of the same open
 * explains is not repeated (the missing file's banner already says which edits went and where).
 */
export function openNoticeBanners(notices: readonly CoreProjectNotice[]): CoreProjectBanner[] {
  const explained = notices.some((n) => n.kind === 'audioSourceMissing');
  const out: CoreProjectBanner[] = [];
  for (const n of notices) {
    if (explained && n.kind === 'setAside') continue;
    const b = noticeBanner(n);
    if (b) out.push(b);
  }
  return out;
}

/** The user-facing refusal for a Save As the core refuses as READ_ONLY. */
export function saveAsReadOnlyMessage(why: string | null): string {
  return `This project is read-only${why ? ` (${why})` : ''}, so it can't be copied with Save As. Only a project whose upgrade failed can be saved to a new copy.`;
}

/**
 * S-572: the read-only state a failed write leaves (`writeFailed`: the session's `a write failed: <why>`, or the
 * snapshot's same words): the document itself is writable (mode `readWrite`), the core writes nothing more.
 */
export function isWriteFailedReadOnly(mode: CoreDocumentMode, why: string | null): boolean {
  return mode === 'readWrite' && (why ?? '').startsWith('a write failed');
}

const BRING_BACK = 'Connect the drive again, or put the folder back where it was';
const DRIVE_GONE = 'The drive or folder with this project was not there when a change was to be written';

/** Why the project's own file could not be written, as the start of a sentence. */
function writeFailedCause(why: unknown): string {
  if (isDiskFullText(why)) return 'The disk is full';
  if (isDriveGoneText(why, process.platform)) return DRIVE_GONE;
  return "The project's folder can't be written";
}

/** Changes of the open project that a failed write left in the engine's memory: whoever leaves the project loses them. */
export interface UnsavedInMemory {
  projectName: string;
  changes: number;
  cause: 'disk-full' | 'drive-gone' | 'not-writable';
}

export const unsavedCause = (why: string | null): UnsavedInMemory['cause'] =>
  (isDiskFullText(why) ? 'disk-full' : isDriveGoneText(why, process.platform) ? 'drive-gone' : 'not-writable');

/** What is not saved and why. */
const CAUSE_WORDS: Record<UnsavedInMemory['cause'], string> = { 'disk-full': 'the disk is full', 'drive-gone': "the project's drive or folder is not there", 'not-writable': "the project's folder can't be written" };
export function unsavedInMemoryMessage({ projectName, changes, cause }: UnsavedInMemory): string {
  const last = changes === 1 ? 'The last change' : `The last ${changes} changes`;
  return `${last} to "${projectName}" ${changes === 1 ? 'is' : 'are'} not saved, because ${CAUSE_WORDS[cause]}.`;
}

/** The ways to keep them. */
export function keepUnsavedAdvice({ changes, cause }: UnsavedInMemory): string {
  const keeps = `Save As… keeps ${changes === 1 ? 'it' : 'them'}: choose`;
  if (cause === 'disk-full') return `${keeps} a place with free space. Or make room on this disk first, then Save As… works here too.`;
  // A copy is made of the project's own files too, so there is none while they are away.
  return cause === 'drive-gone' ? `${BRING_BACK} first, then Save As… keeps ${changes === 1 ? 'it' : 'them'}.` : `${keeps} a folder that can be written.`;
}

/** S-572: Save refused on a read-only project, in words: why, then Save As when it may write a copy. */
export function saveReadOnlyMessage(why: string | null, saveAsMayCopy: boolean): string {
  // The system's own refusal: its line holds folders and a number, and says nothing that a musician can act on.
  if (saveAsMayCopy && /^a write failed: .*\(os error \d+\)/s.test(why ?? '')) {
    return `${writeFailedCause(why)}, and this project takes no more changes. ${isDriveGoneText(why, process.platform) ? `${BRING_BACK}, then use` : 'Use'} Save As… to write a copy: it gets everything you see here.`;
  }
  const because = `This project can't be saved: it is read-only${why ? ` (${why})` : ''}.`;
  return saveAsMayCopy ? `${because} Use Save As… to write a copy.` : `${because} Save As can't copy it either.`;
}

/**
 * S-572: the core refused a Save As after a failed write (sas-engine-core l2-package `control.rs` project_save_as and
 * `writer.rs` save_as refuse every copy once a write failed; only a failed upgrade commit or a held identity may be
 * copied): the copy is not written, and the edits the failure names stay in memory only.
 */
export function saveAsAfterWriteFailedMessage(why: string | null, unsaved: number): string {
  const lost = unsaved > 0 ? ` ${edits(unsaved)} ${unsaved === 1 ? 'is' : 'are'} only in memory: closing the project loses ${unsaved === 1 ? 'it' : 'them'}.` : '';
  return `Save As could not write a copy: after a failed write the new engine refuses every write, a copy included${why ? ` (${why})` : ''}.${lost}`;
}

/** The most severe sticky banner among a project's mode and notices (the one the header shows), or null. */
export function stickyBanner(mode: CoreDocumentMode, why: string | null, notices: readonly CoreProjectNotice[]): CoreProjectBanner | null {
  const rank: Record<CoreBannerSeverity, number> = { error: 3, warning: 2, info: 1 };
  let best: CoreProjectBanner | null = null;
  for (const b of [...notices.map(noticeBanner), modeBanner(mode, why)]) {
    if (!b || !b.sticky) continue;
    if (!best || rank[b.severity] > rank[best.severity]) best = b;
  }
  return best;
}

/**
 * S-614 (S-588 S2): `project.save` answered `{success: false, errorCode: "SAVE_WRITE_FAILED", why, refused: true,
 * code}`: the refusal in words, never the write-failure ones (the project stays writable; nothing is lost).
 */
export function saveRefusedMessage(code: string | null, why: string | null): string {
  if (code === 'FILE_HELD') return `Not saved yet. ${FILE_HELD_WORDS}`;
  return `The project was not saved: ${refusalCause(code, null)}${why ? ` (${why})` : ''}. Nothing is lost and you can keep working: every edit is kept and replays the next time the project opens, ${replayCondition(code, 'they')}. ${refusalCure(code)}, then save again.`;
}

/** S-614 (S-588 S8): what `project.close` answered about the closed project's last changes. */
export interface CoreCloseOutcome {
  /** False when the close's commit did not land (`saved: false`); true for a clean close; null when not said. */
  saved: boolean | null;
  refused: boolean;
  code: string | null;
  path?: string | null;
  unsavedCount: number | null;
  /** A write failure at the close's flush (`failed: why`). */
  failed: string | null;
}

/**
 * S-614: a close whose commit did not land, in words naming the closed project (null for a clean close). Refused: the
 * tail is durable and replays at the next open. Failed: a write failure, never told as a clean save.
 */
export function closeUnsavedMessage(projectName: string, o: CoreCloseOutcome): string | null {
  if (o.saved !== false) return null;
  const name = projectName !== '' ? `"${projectName}"` : 'The project';
  const k = o.unsavedCount ?? 0;
  const what = k > 0 ? edits(k) : 'its last changes';
  if (o.failed !== null || !o.refused) {
    return `${name} closed, but ${what} could not be written, because ${CAUSE_WORDS[unsavedCause(o.failed)]}. What was written before is there when you open it again.`;
  }
  if (o.code === 'FILE_HELD') return fileHeldClosed(name, k);
  return `${name} closed with ${what} that could not be saved: ${refusalCause(o.code, o.path ?? null)}. Nothing is lost: ${k === 1 ? 'it is' : 'they are'} kept and replay${k === 1 ? 's' : ''} the next time you open it, ${replayCondition(o.code, k === 1 ? 'it' : 'they')}.`;
}
