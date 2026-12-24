/**
 * S-522: the arranger pane's and the Space key's transport doors (`arrangement:play` / `stop` / `seek` / `setLoop` /
 * `setLevelStreaming` / `getPosition`, ipc-handlers/arrangement.ts) on a project of the Rust core. Each answers in its
 * legacy IPC shape (`ArrangementIpcReply`), over the same core calls the agent tools make
 * (core-arrangement-transport.ts): the core cues the project's ONE arrangement itself, so there is no arrange mode or
 * app-side build. A refusal carries the core's words as `userMessage` (a render lock, no stems, a refused loop).
 *
 * The handlers call these only while a core project is open; the legacy controller never runs there.
 */

import type { ArrangementIpcReply, ArrangementPlayheadSample } from '../../shared/types/arrangement-editor.types';
import {
  coreArrangementLevelStreaming,
  coreArrangementPlay,
  coreArrangementPosition,
  coreArrangementSeek,
  coreSeekRollIn,
  coreArrangementSetLoop,
  coreArrangementState,
  coreArrangementStop,
  coreArrangementTarget,
  coreStemCounts,
  cueCoreArrangement,
  framesPerBeat,
  layersNeedingStems,
  layersNotPlayed,
  type CoreArrangementState,
  type CoreLayer,
  type CoreTransportResult,
} from './core-arrangement-transport';
import { whilePlayWaits } from './core-arrangement-ahead';
import { findCoreTrack } from './core-document';
import { notPlayedWords } from './layers-not-played';
import { readCoreArrangement, sectionEndQn } from './core-arrangement-doc';
import { ENGINE_BUSY_HANDOFF, HANDOFF_BUSY_REFUSED_MESSAGE, isHandoffBusy } from '../../audio-engine/engine-busy';
import { isPlayCancelled, PLAY_CANCELLED, PLAY_CANCELLED_MESSAGE } from './play-cancelled';

type Fail = { ok: false; errorCode: string; error: string; retryable: boolean; details?: unknown };

function failReply(f: Fail): { ok: false; error: string; errorCode: string; userMessage: string } {
  // S-675 (core S-672 / S-673, KI-75): a Play met a playback handoff under way: retryable, told in plain words.
  if (isHandoffBusy(f)) return { ok: false, error: f.error, errorCode: ENGINE_BUSY_HANDOFF, userMessage: HANDOFF_BUSY_REFUSED_MESSAGE };
  // S-761 (core S-716): a held Play that was cancelled: plain words (the pane shows them as a calm notice).
  if (isPlayCancelled(f)) return { ok: false, error: f.error, errorCode: PLAY_CANCELLED, userMessage: PLAY_CANCELLED_MESSAGE };
  return { ok: false, error: f.error, errorCode: f.errorCode, userMessage: f.error };
}

/** S-675: the IPC refusal reply (exported for its test). */
export const coreIpcFailReply = failReply;

type Done = ArrangementIpcReply<true>;

function asReply<T>(r: CoreTransportResult<T>): Done {
  return r.ok ? { ok: true, data: true } : failReply(r);
}

function refused(errorCode: string, error: string, userMessage = error): Done {
  return { ok: false, error, errorCode, userMessage };
}

function noTarget(): { ok: false; error: string; errorCode: string; userMessage: string } | null {
  const t = coreArrangementTarget();
  if (t.ok) return null;
  const errorCode = t.absence === 'not-loaded' ? 'NO_PROJECT' : 'ARRANGEMENT_EMPTY';
  return { ok: false, error: t.error, errorCode, userMessage: t.error };
}

/** S-525 (red team S-8): how many layers of a cued plan would play silent, and their names. Pure. */
export function silentLayersOf(s: CoreArrangementState, nameOf: (trackId: string) => string | null): { total: number; silent: string[] } {
  const c = coreStemCounts(s);
  const silent: string[] = [];
  const seen = new Set<string>();
  for (const l of layersNeedingStems(s)) {
    if (l.why !== 'missing' || seen.has(l.trackId)) continue;
    seen.add(l.trackId);
    silent.push(nameOf(l.trackId) ?? l.trackId);
  }
  return { total: c.total, silent };
}

/** The words for a Play that some unrendered layers would leave silent (null: every layer has a stem). Pure. */
export function silentLayersWords(silent: readonly string[]): string | null {
  if (silent.length === 0) return null;
  const shown = silent.slice(0, 5).map((n) => `"${n}"`).join(', ');
  const more = silent.length > 5 ? ` and ${silent.length - 5} more` : '';
  return `${silent.length === 1 ? '1 layer has' : `${silent.length} layers have`} no stem yet and ${silent.length === 1 ? 'plays' : 'play'} silent: ${shown}${more}. Press Render stale in the arrangement header (agents: arrangement_start) to render ${silent.length === 1 ? 'it' : 'them'}.`;
}

/** S-912 r2: Play renders missing stems itself, so this is said only when none of them could be rendered. */
export const STEMS_PENDING_WORDS = "The arrangement's layer stems could not be rendered, so it would play silent. Press Render stale in the arrangement header (agents: arrangement_start) to try again, then press Play.";

/**
 * S-912 r2: the app's render lock as Play reads it (the arrangement's own stems job holds it as `arrangement-prep`).
 * `null`: not configured (a test, a headless start before bootstrap).
 */
export interface CorePlayLock {
  kind(): string | null;
  whenReleased(timeoutMs: number): Promise<boolean>;
}

async function appRenderLock(): Promise<CorePlayLock | null> {
  try {
    const { getTransitionRenderLock } = await import('./transition-render-lock');
    const l = getTransitionRenderLock();
    return { kind: () => l.getActiveKind(), whenReleased: (ms) => l.whenReleased(ms) };
  } catch {
    return null;
  }
}

let playLock: () => Promise<CorePlayLock | null> = appRenderLock;

export function _setCorePlayLockForTests(next: (() => Promise<CorePlayLock | null>) | null): void {
  playLock = next ?? appRenderLock;
}

type Broadcast = (channel: string, payload: unknown) => void;

function defaultBroadcast(channel: string, payload: unknown): void {
  void import('electron')
    .then(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(channel, payload);
      }
    })
    .catch(() => undefined);
}

let broadcaster: Broadcast = defaultBroadcast;

export function _setCorePlayBroadcastForTests(next: Broadcast | null): void {
  broadcaster = next ?? defaultBroadcast;
}

/** How long a Play waits for the arrangement's stems job (its lock's own bound is 5 minutes; a long song, more). */
export const PLAY_PREP_WAIT_MS = 20 * 60_000;
/** After the app's lock is released, how long a Play waits for the core's counted lock to follow (its release RPC). */
export const CORE_LOCK_SETTLE_MS = 3_000;

export const PLAY_WAITS_FOR_STEMS_WORDS = "Rendering the arrangement's layer stems; it plays when they are ready.";

/** Where Play begins: where it was asked to, or at the playhead, or at the start when the song has ended. */
export async function playsFrom(fromSeconds?: number): Promise<number> {
  if (fromSeconds !== undefined) return fromSeconds;
  const at = await coreArrangementPosition();
  return at.ok && at.data.positionSeconds < at.data.lengthSeconds ? at.data.positionSeconds : 0;
}

/** A Stop (or another Play) moves this: a Play still waiting for its stems does not start afterwards. */
let playGen = 0;

/**
 * S-912 r2: wait while the arrangement's stems job holds the app's render lock, then until the core's counted lock is
 * free too. The core refuses `arrangement.play` under ANY render lock (`ARRANGEMENT_RENDER_LOCKED`), so a Play pressed
 * after Render stale (or after `arrangement_start`) was refused in the core's raw words while its stems rendered.
 * Returns false when the wait ran out or the play was cancelled (`gen` moved). Exported for the `arrangement_play` tool.
 */
export async function waitForArrangementPrep(gen: number | null, onWait?: () => void): Promise<boolean> {
  const lock = await playLock();
  if (lock && lock.kind() === 'arrangement-prep') {
    onWait?.();
    const released = await lock.whenReleased(PLAY_PREP_WAIT_MS);
    if (!released) return false;
    if (gen !== null && gen !== playGen) return false;
  } else {
    return true;
  }
  const end = Date.now() + CORE_LOCK_SETTLE_MS;
  for (;;) {
    const s = await coreArrangementState();
    if (!s.ok || !s.data.renderLock.held || Date.now() > end) return true;
    await new Promise((r) => setTimeout(r, 25));
    if (gen !== null && gen !== playGen) return false;
  }
}

function cancelledReply(): { ok: false; error: string; errorCode: string; userMessage: string } {
  return { ok: false, error: PLAY_CANCELLED_MESSAGE, errorCode: PLAY_CANCELLED, userMessage: PLAY_CANCELLED_MESSAGE };
}

/** Play means arranging, whoever pressed it: from now on the layers follow each edit. */
export async function arrangingNow(projectId: string): Promise<void> {
  if (coreArrangementTarget().ok) (await import('./core-arrangement-pane')).setArranging(projectId);
}

/**
 * `arrangement:play` → `true` (the core answers once it plays). S-525 (red team S-8): never a silent Play without a
 * word. S-912 r2: Play waits for what it needs, as the legacy Play (S-115): a stems job under way (Render stale,
 * `arrangement_start`) is waited for, and layers with no stem or an outdated one are rendered first (the app's render lock stops the
 * decks), then it plays: Render and Play, or Play alone, is one action. It waits only until the rest will be ready before
 * it is heard; that is rendered while the song plays. Only when no layer could be rendered is Play
 * refused as `STEMS_PENDING`; when some still have none it plays and `userMessage` names the silent layers. A Stop
 * while it waits cancels it (`PLAY_CANCELLED`, a calm notice).
 */
export async function coreIpcPlay(fromSeconds?: number): Promise<ArrangementIpcReply<true | 'pending'>> {
  const none = noTarget();
  if (none) return none;
  const t = coreArrangementTarget();
  if (!t.ok) return { ok: false, error: t.error };
  const gen = ++playGen;
  const pending = (): void => broadcaster('arrangement:playback-event', { type: 'play-pending', message: PLAY_WAITS_FOR_STEMS_WORDS });
  const from = await playsFrom(fromSeconds);
  if (!(await whilePlayWaits(from, () => waitForArrangementPrep(gen, pending)))) return cancelledReply();
  let left: readonly CoreLayer[] = [];
  let words: string | null = null;
  // Cued anew: the plan the engine holds can be from before an edit made while composing, and then calls an old layer fresh.
  let cued = await cueCoreArrangement(t.target.arrangementId);
  // A held render lock (not the stems job's: an export, a freeze) is the core's own refusal (its words), so the stem
  // check is left to the next press.
  if (cued.ok && !cued.data.renderLock.held && !cued.data.playing) {
    const nameOf = (trackId: string): string | null => findCoreTrack(t.target.doc.project, trackId)?.track.name ?? null;
    if (layersNeedingStems(cued.data).length > 0) {
      pending();
      const { prepareToPlay } = await import('../tools/core/core-transport-handlers');
      const made = await prepareToPlay(t.target, from);
      if (made.ok) left = made.data.left;
      if (gen !== playGen) {
        await renderLeft(left);
        return cancelledReply();
      }
      if (made.ok) cued = await cueCoreArrangement(t.target.arrangementId);
    }
    if (cued.ok) {
      const { total, silent } = silentLayersOf(without(cued.data, left), nameOf);
      const never = notPlayedWords(layersNotPlayed(cued.data).map(({ trackId, cause }) => ({ cause, name: nameOf(trackId) ?? trackId })));
      if (never && silent.length + layersNotPlayed(cued.data).length >= total) return refused('LAYERS_NOT_PLAYED', never);
      if (total > 0 && silent.length >= total) return refused('STEMS_PENDING', `STEMS_PENDING: ${total} layer stem(s) are missing`, STEMS_PENDING_WORDS);
      words = [silentLayersWords(silent), never].filter((w) => w !== null).join(' ') || null;
    }
  }
  let r = await coreArrangementPlay(t.target.arrangementId, fromSeconds);
  // The song has ended: Play starts it again.
  if (!r.ok && r.errorCode === 'ARRANGEMENT_AT_END' && fromSeconds === undefined) r = await coreArrangementPlay(t.target.arrangementId, 0);
  if (r.ok) await arrangingNow(t.target.projectId);
  await renderLeft(left);
  if (!r.ok) return failReply(r);
  return words ? { ok: true, data: true, userMessage: words } : { ok: true, data: true };
}

/** The layers a Play did not wait for. */
export async function renderLeft(left: readonly CoreLayer[]): Promise<void> {
  if (left.length > 0) (await import('./core-arrangement-pane')).renderWhilePlaying(left);
}

/** The state without these layers. */
export function without(s: CoreArrangementState, layers: readonly CoreLayer[]): CoreArrangementState {
  const ids = new Set(layers.map(({ trackId }) => trackId));
  return { ...s, tracks: s.tracks.filter(({ trackId }) => !ids.has(trackId)), missingStems: s.missingStems.filter(({ trackId }) => !ids.has(trackId)) };
}

export async function coreIpcStop(returnToStart: boolean): Promise<Done> {
  playGen += 1; // S-912 r2: a Play still waiting for its stems does not start after the Stop
  return asReply(await coreArrangementStop(returnToStart));
}

/** `arrangement:seek`: cues the project's arrangement first when the core holds another (or none). */
export async function coreIpcSeek(seconds: number): Promise<Done> {
  const t = coreArrangementTarget();
  if (!t.ok) return refused('ARRANGEMENT_EMPTY', t.error);
  let s = await coreArrangementState();
  if (s.ok && !(s.data.built && s.data.arrangementId === t.target.arrangementId)) {
    const cued = await cueCoreArrangement(t.target.arrangementId);
    if (!cued.ok) return asReply(cued);
    s = cued;
  }
  return asReply(await coreArrangementSeek(Math.max(0, seconds), { rollIn: s.ok && coreSeekRollIn(s.data) }));
}

/**
 * `arrangement:setLoop` (loop this section, the legacy ⟲), or null to clear. The core loops any range, a section that
 * starts later included (S-632, sas-engine-core f08ef08: KI-9 closed); an older core's refusal is shown in its words.
 */
export async function coreIpcSetLoop(instanceId: string | null): Promise<Done> {
  const t = coreArrangementTarget();
  if (!t.ok) return refused('ARRANGEMENT_EMPTY', t.error);
  if (instanceId === null) return asReply(await coreArrangementSetLoop(t.target.arrangementId, null));
  const read = await readCoreArrangement();
  if (!read.ok) return refused(read.errorCode, read.error);
  const inst = read.data.summary.instances.find((i) => i.instanceId === instanceId);
  if (!inst) return refused('NOT_FOUND', `No such section: ${instanceId}`, 'That section is no longer in the arrangement.');
  const s = await cueCoreArrangement(t.target.arrangementId);
  if (!s.ok) return asReply(s);
  const fpb = framesPerBeat(t.target.doc, s.data);
  const startFrame = Math.round(inst.startQn * fpb);
  const endFrame = Math.min(s.data.lengthFrames, Math.round(sectionEndQn(inst) * fpb));
  const r = await coreArrangementSetLoop(t.target.arrangementId, { startFrame, endFrame });
  if (!r.ok && r.errorCode === 'UNSUPPORTED') {
    const words = `The new engine could not loop this section: ${r.error}`;
    return refused(r.errorCode, r.error, words);
  }
  return asReply(r);
}

/** `arrangement:setLevelStreaming`: the core sends `arrangementLevels` in C++'s shape (the meters are relayed as before). */
export async function coreIpcLevelStreaming(enabled: boolean): Promise<Done> {
  return asReply(await coreArrangementLevelStreaming(enabled));
}

/** `arrangement:getPosition`: the playhead resync read (the core answers a position even with nothing cued). */
export async function coreIpcPosition(): Promise<ArrangementIpcReply<ArrangementPlayheadSample | null>> {
  const r = await coreArrangementPosition();
  if (!r.ok) return failReply(r);
  return { ok: true, data: { positionSeconds: r.data.positionSeconds, playing: r.data.playing } };
}
